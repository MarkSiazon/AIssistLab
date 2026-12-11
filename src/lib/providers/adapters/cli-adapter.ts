import path from "node:path";
import { createAsyncTtlCache } from "@/lib/async-ttl-cache";
import {
  discoverCliCommand,
  type CliDiscoveryDeps,
  type CliDiscoverySpec,
} from "@/lib/providers/discovery";
import {
  sanitizeLoginLaunchResult,
  sanitizeProviderText,
  sanitizeProviderValue,
} from "@/lib/providers/sanitize";
import {
  SMOKE_TEST_PROMPT,
  buildProviderConfigFingerprint,
  buildSanitizedCliEnv,
  categorizeSmokeFailure,
  getProviderSmokeTest,
  isInteractivePermissionPrompt,
  rememberProviderSmokeTest,
  resolveProviderSmokeState,
} from "@/lib/providers/smoke-state";
import type {
  AiRuntimeProvider,
  GenerateEvent,
  GenerateInput,
  LoginLaunchResult,
  ProviderCapability,
  ProviderDiscovery,
  ProviderDiscoveryOptions,
  ProviderStatus,
  SmokeTestResult,
} from "@/lib/providers/types";
import {
  launchVisibleCommand,
  runProcess,
  type ProcessResult,
} from "@/lib/rag/claude-cli-process";
import {
  getRuntimeProviderValue,
  type ProviderRuntimeKey,
} from "@/lib/settings/runtime-config";

interface CliAdapterConfig {
  id: string;
  label: string;
  explicitEnvKey: ProviderRuntimeKey;
  knownInstallPaths?: CliDiscoverySpec["knownInstallPaths"];
  pathCommands: readonly string[];
  versionArgs?: readonly string[];
  capabilities: readonly ProviderCapability[];
  installHint: string;
  requireLocalhostOnly?: boolean;
  extraChildEnv?: Record<string, string>;
  buildSmokeArgs: (matchedCommand: string, prompt: string) => string[];
  buildLoginArgs?: (matchedCommand: string) => string[];
  extractOutputText?: (rawStdout: string) => string;
  extractOutputError?: (rawStdout: string) => string | null;
  detectInteractivePrompt?: boolean;
  failedSmokeFixHint?: string;
  fallbackCommandWarning?: (matchedCommandName: string) => string | null;
}

export interface Tier1CliAdapterDeps extends CliDiscoveryDeps {
  runSmokeProcess?: (
    command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; timeoutMs: number },
  ) => Promise<ProcessResult>;
  launchLoginProcess?: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => void;
}

const DISCOVERY_CACHE_TTL_MS = 10_000;
const DEFAULT_SMOKE_TIMEOUT_MS = 30_000;
export const MAX_CLI_NDJSON_BYTES = 1_048_576;
const MAX_CLI_NDJSON_LINES = 5_000;
const CLI_ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

const OPENCODE_IGNORED_EVENT_TYPES = new Set([
  "reasoning",
  "thinking",
  "step_start",
  "step_finish",
  "tool_use",
  "tool_call",
  "tool_result",
  "error",
]);

const AIDER_FORBIDDEN_FLAGS = new Set([
  "--yes",
  "--yes-always",
  "-y",
  "--auto-commits",
]);

const CURSOR_AGENT_FORBIDDEN_FLAGS = new Set([
  "-f",
  "--force",
  "--yolo",
  "--approve-mcps",
  "--trust",
  "--auto-review",
]);

const CURSOR_AGENT_IGNORED_EVENT_TYPES = new Set([
  ...OPENCODE_IGNORED_EVENT_TYPES,
  "system",
]);

function isHostedProductionEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): boolean {
  const vercel = env.VERCEL !== undefined ? env.VERCEL : process.env.VERCEL;
  if (vercel && vercel !== "0" && vercel !== "false") {
    return true;
  }
  const nodeEnv =
    env.NODE_ENV !== undefined ? env.NODE_ENV : process.env.NODE_ENV;
  return nodeEnv === "production";
}

function productionRejectedMessage(label: string): string {
  return `${label} is disabled in hosted production (production_rejected).`;
}

function productionRejectedFix(label: string): string {
  return `Run AIssistLab on localhost (development mode) to use ${label}, or select a hosted API or gateway provider.`;
}

function extractStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return null;
}

/** Extract bounded assistant text from OpenCode `--format json` NDJSON event lines. */
export function extractOpenCodeNdjsonText(rawStdout: string): string {
  const cleaned = rawStdout.replace(CLI_ANSI_ESCAPE_RE, "");
  if (Buffer.byteLength(cleaned, "utf8") > MAX_CLI_NDJSON_BYTES) {
    throw new Error("CLI NDJSON output exceeded maximum size limit.");
  }

  const lines = cleaned.split(/\r?\n/);
  if (lines.length > MAX_CLI_NDJSON_LINES) {
    throw new Error("CLI NDJSON output exceeded maximum line limit.");
  }

  let parsedJsonCount = 0;
  const chunks: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    parsedJsonCount += 1;

    const obj = parsed as Record<string, unknown>;
    const eventType =
      typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
    if (eventType && OPENCODE_IGNORED_EVENT_TYPES.has(eventType)) {
      continue;
    }

    const part = obj.part;
    if (part && typeof part === "object" && !Array.isArray(part)) {
      const partObj = part as Record<string, unknown>;
      const partType =
        typeof partObj.type === "string"
          ? partObj.type.trim().toLowerCase()
          : "";
      if (!partType || !OPENCODE_IGNORED_EVENT_TYPES.has(partType)) {
        const partText = extractStringField(partObj, ["text", "content"]);
        if (partText) {
          chunks.push(partText);
          continue;
        }
      }
    }

    const delta = obj.delta;
    if (delta && typeof delta === "object" && !Array.isArray(delta)) {
      const deltaText = extractStringField(delta as Record<string, unknown>, [
        "text",
        "content",
      ]);
      if (deltaText) {
        chunks.push(deltaText);
        continue;
      }
    }

    const message = obj.message;
    if (message && typeof message === "object" && !Array.isArray(message)) {
      const messageText = extractStringField(
        message as Record<string, unknown>,
        ["content", "text"],
      );
      if (messageText) {
        chunks.push(messageText);
        continue;
      }
    }

    const topLevel = extractStringField(obj, [
      "text",
      "response",
      "result",
      "content",
      "output",
    ]);
    if (topLevel) {
      chunks.push(topLevel);
    }
  }

  if (parsedJsonCount > 0) {
    return chunks.join("").trim();
  }
  return cleaned.trim();
}

function extractOpenCodeNdjsonError(rawStdout: string): string | null {
  const cleaned = rawStdout.replace(CLI_ANSI_ESCAPE_RE, "");
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      const obj = parsed as Record<string, unknown>;
      const eventType =
        typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
      if (eventType !== "error") continue;
      if (typeof obj.message === "string" && obj.message.trim()) {
        return obj.message.trim();
      }
      if (typeof obj.error === "string" && obj.error.trim()) {
        return obj.error.trim();
      }
      if (obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)) {
        const errMsg = (obj.error as { message?: unknown }).message;
        if (typeof errMsg === "string" && errMsg.trim()) {
          return errMsg.trim();
        }
      }
    } catch {
      /* Ignore malformed error line */
    }
  }
  return null;
}

function assertSafeAiderArgs(args: string[]): string[] {
  for (const arg of args) {
    const flag = arg.split("=")[0]?.trim().toLowerCase();
    if (flag && AIDER_FORBIDDEN_FLAGS.has(flag)) {
      throw new Error(
        "Aider adapter forbids auto-approve or auto-commit flags.",
      );
    }
  }
  for (const requiredFlag of ["--no-auto-commits", "--dry-run", "--no-git"]) {
    if (!args.includes(requiredFlag)) {
      throw new Error(
        `Aider adapter requires ${requiredFlag} for no-write execution.`,
      );
    }
  }
  return args;
}

function readFlagValue(args: readonly string[], flagName: string): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === flagName) {
      return args[i + 1] ?? null;
    }
    if (arg.startsWith(`${flagName}=`)) {
      return arg.slice(flagName.length + 1);
    }
  }
  return null;
}

/** Validate that Cursor Agent CLI arguments enforce read-only headless JSON execution. */
export function assertSafeCursorAgentArgs(args: string[]): string[] {
  for (const arg of args) {
    const flag = arg.split("=")[0]?.trim().toLowerCase();
    if (flag && CURSOR_AGENT_FORBIDDEN_FLAGS.has(flag)) {
      throw new Error(
        `Cursor Agent adapter forbids auto-approve or unsafe flag (${flag}).`,
      );
    }
  }

  if (!args.includes("--print") && !args.includes("-p")) {
    throw new Error("Cursor Agent adapter requires --print for headless execution.");
  }

  const mode = readFlagValue(args, "--mode")?.trim().toLowerCase();
  if (mode !== "ask" && mode !== "plan") {
    throw new Error(
      'Cursor Agent adapter requires --mode ask or --mode plan for read-only execution.',
    );
  }

  const outputFormat = readFlagValue(args, "--output-format")
    ?.trim()
    .toLowerCase();
  if (outputFormat !== "json") {
    throw new Error(
      "Cursor Agent adapter requires --output-format json for headless execution.",
    );
  }

  return args;
}

const CONTINUE_FORBIDDEN_FLAGS = new Set(["--auto", "--allow"]);
const GOOSE_FORBIDDEN_FLAGS = new Set([
  "--with-extension",
  "--with-builtin",
  "--with-remote-extension",
  "--auto",
]);
const CLINE_FORBIDDEN_FLAGS = new Set(["-y", "--yolo"]);

/** Validate that Continue CLI (`cn`) arguments enforce read-only headless JSON execution. */
export function assertSafeContinueArgs(args: string[]): string[] {
  for (const arg of args) {
    const flag = arg.split("=")[0]?.trim().toLowerCase();
    if (flag && CONTINUE_FORBIDDEN_FLAGS.has(flag)) {
      throw new Error(
        `Continue CLI adapter forbids auto-approve or write-tool flag (${flag}).`,
      );
    }
  }
  if (!args.includes("-p") && !args.includes("--print")) {
    throw new Error("Continue CLI adapter requires -p/--print for headless execution.");
  }
  if (!args.includes("--readonly")) {
    throw new Error("Continue CLI adapter requires --readonly for no-write execution.");
  }
  if (readFlagValue(args, "--format")?.trim().toLowerCase() !== "json") {
    throw new Error("Continue CLI adapter requires --format json.");
  }
  return args;
}

/** Validate that Goose CLI (`goose`) arguments enforce session-less headless JSON execution. */
export function assertSafeGooseArgs(args: string[]): string[] {
  for (const arg of args) {
    const flag = arg.split("=")[0]?.trim().toLowerCase();
    if (flag && GOOSE_FORBIDDEN_FLAGS.has(flag)) {
      throw new Error(
        `Goose adapter forbids extension or auto-approve flag (${flag}).`,
      );
    }
  }
  if (!args.includes("run")) {
    throw new Error("Goose adapter requires the `run` subcommand.");
  }
  if (!args.includes("--no-session")) {
    throw new Error("Goose adapter requires --no-session.");
  }
  if (readFlagValue(args, "--output-format")?.trim().toLowerCase() !== "json") {
    throw new Error("Goose adapter requires --output-format json.");
  }
  if (!args.includes("--text")) {
    throw new Error("Goose adapter requires --text.");
  }
  return args;
}

/** Validate that Cline CLI (`cline`) arguments enforce plan-mode read-only JSON execution. */
export function assertSafeClineArgs(args: string[]): string[] {
  for (const arg of args) {
    const lower = arg.trim().toLowerCase();
    const flag = lower.split("=")[0] ?? "";
    if (CLINE_FORBIDDEN_FLAGS.has(flag)) {
      throw new Error(`Cline adapter forbids auto-approve flag (${flag}).`);
    }
    if (flag === "--auto-approve" && lower.includes("=")) {
      const val = lower.slice("--auto-approve=".length).trim();
      if (val !== "false") {
        throw new Error("Cline adapter forbids --auto-approve values other than false.");
      }
    }
  }
  if (!args.includes("--plan") && !args.includes("-p")) {
    throw new Error("Cline adapter requires --plan for read-only execution.");
  }
  if (!args.includes("--json")) {
    throw new Error("Cline adapter requires --json.");
  }
  if (readFlagValue(args, "--auto-approve")?.trim().toLowerCase() !== "false") {
    throw new Error("Cline adapter requires --auto-approve false.");
  }
  return args;
}

function extractMessageContentText(content: unknown): string | null {
  if (typeof content === "string" && content.length > 0) {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const itemObj = item as Record<string, unknown>;
      const itemType =
        typeof itemObj.type === "string"
          ? itemObj.type.trim().toLowerCase()
          : "";
      if (itemType && itemType !== "text" && itemType !== "output_text") {
        continue;
      }
      if (typeof itemObj.text === "string" && itemObj.text.length > 0) {
        parts.push(itemObj.text);
      }
    }
    return parts.length > 0 ? parts.join("") : null;
  }
  return null;
}

function parseJsonPayloadObjects(cleaned: string): Record<string, unknown>[] {
  if (Buffer.byteLength(cleaned, "utf8") > MAX_CLI_NDJSON_BYTES) {
    throw new Error("CLI JSON output exceeded maximum size limit.");
  }

  const trimmedAll = cleaned.trim();
  if (trimmedAll.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmedAll) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return [parsed as Record<string, unknown>];
      }
    } catch {
      /* Fall through to NDJSON line-by-line parsing */
    }
  }

  const lines = cleaned.split(/\r?\n/);
  if (lines.length > MAX_CLI_NDJSON_LINES) {
    throw new Error("CLI JSON output exceeded maximum line limit.");
  }

  const objects: Record<string, unknown>[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        objects.push(parsed as Record<string, unknown>);
      }
    } catch {
      /* Ignore non-JSON or malformed line */
    }
  }
  return objects;
}

/** Extract bounded assistant text from Cursor Agent `--output-format json` JSON or NDJSON output. */
export function extractCursorAgentJsonText(rawStdout: string): string {
  const cleaned = rawStdout.replace(CLI_ANSI_ESCAPE_RE, "");
  const objects = parseJsonPayloadObjects(cleaned);
  if (objects.length === 0) {
    return cleaned.trim();
  }

  const chunks: string[] = [];
  let resultText: string | null = null;

  for (const obj of objects) {
    const eventType =
      typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
    if (obj.is_error === true) continue;
    if (eventType && CURSOR_AGENT_IGNORED_EVENT_TYPES.has(eventType)) {
      continue;
    }

    if (eventType === "result" || eventType === "run_result") {
      const finalText = extractStringField(obj, [
        "result",
        "text",
        "response",
        "content",
        "output",
      ]);
      if (finalText) {
        resultText = finalText;
      }
      continue;
    }

    const delta = obj.delta;
    if (delta && typeof delta === "object" && !Array.isArray(delta)) {
      const deltaText = extractStringField(delta as Record<string, unknown>, [
        "text",
        "content",
      ]);
      if (deltaText) {
        chunks.push(deltaText);
        continue;
      }
    }

    const message = obj.message;
    if (message && typeof message === "object" && !Array.isArray(message)) {
      const messageObj = message as Record<string, unknown>;
      const msgContent = extractMessageContentText(messageObj.content);
      if (msgContent) {
        chunks.push(msgContent);
        continue;
      }
      if (typeof messageObj.text === "string" && messageObj.text.length > 0) {
        chunks.push(messageObj.text);
        continue;
      }
    }

    const topLevel = extractStringField(obj, [
      "result",
      "text",
      "response",
      "content",
      "output",
    ]);
    if (topLevel) {
      chunks.push(topLevel);
    }
  }

  return chunks.join("").trim() || resultText?.trim() || "";
}

/** Extract error message from Cursor Agent JSON/NDJSON error envelopes. */
export function extractCursorAgentJsonError(rawStdout: string): string | null {
  const cleaned = rawStdout.replace(CLI_ANSI_ESCAPE_RE, "");
  const lines = cleaned.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      const obj = parsed as Record<string, unknown>;
      const eventType =
        typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
      const isError = obj.is_error === true || eventType === "error";
      if (!isError) continue;
      if (typeof obj.message === "string" && obj.message.trim()) {
        return obj.message.trim();
      }
      if (typeof obj.error === "string" && obj.error.trim()) {
        return obj.error.trim();
      }
      if (obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)) {
        const errMsg = (obj.error as { message?: unknown }).message;
        if (typeof errMsg === "string" && errMsg.trim()) {
          return errMsg.trim();
        }
      }
      if (obj.is_error === true && typeof obj.result === "string" && obj.result.trim()) {
        return obj.result.trim();
      }
    } catch {
      /* Ignore malformed error line */
    }
  }
  return null;
}

/** Normalize CLI stdout by stripping ANSI escapes and extracting common JSON envelope fields. */
export function extractCliOutputText(rawStdout: string): string {
  const cleaned = rawStdout.replace(CLI_ANSI_ESCAPE_RE, "").trim();
  if (!cleaned.startsWith("{")) {
    return cleaned;
  }
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      for (const key of ["response", "result", "text", "content", "output"]) {
        if (typeof obj[key] === "string" && obj[key].trim()) {
          return obj[key].trim();
        }
      }
      const message = obj.message;
      if (
        message &&
        typeof message === "object" &&
        typeof (message as { content?: unknown }).content === "string" &&
        (message as { content: string }).content.trim()
      ) {
        return (message as { content: string }).content.trim();
      }
    }
  } catch {
    /* Non-JSON or partial brace output falls back to cleaned plain text */
  }
  return cleaned;
}

function createCliAdapter(
  config: CliAdapterConfig,
  deps: Tier1CliAdapterDeps = {},
): AiRuntimeProvider {
  const spec: CliDiscoverySpec = {
    providerId: config.id,
    explicitEnvKey: config.explicitEnvKey,
    knownInstallPaths: config.knownInstallPaths,
    pathCommands: config.pathCommands,
    versionArgs: config.versionArgs ?? ["--version"],
  };

  const runSmokeProcess =
    deps.runSmokeProcess ??
    ((command, args, options) => runProcess(command, args, options));
  const launchLoginProcess = deps.launchLoginProcess ?? launchVisibleCommand;

  const cache = createAsyncTtlCache<
    ProviderDiscovery & { resolvedCommand?: string; matchedCommandName?: string }
  >({
    ttlMs: DISCOVERY_CACHE_TTL_MS,
  });

  function resolveEffectiveEnv(): NodeJS.ProcessEnv | Record<string, string | undefined> {
    if (deps.env) return deps.env;
    const explicit = getRuntimeProviderValue(config.explicitEnvKey);
    return {
      ...process.env,
      ...(explicit !== undefined ? { [config.explicitEnvKey]: explicit } : {}),
    };
  }

  async function runDiscovery(options?: ProviderDiscoveryOptions) {
    const effectiveEnv = resolveEffectiveEnv();
    const explicitVal = effectiveEnv[config.explicitEnvKey] ?? "";
    const cacheKey = `${config.id}:${explicitVal}`;
    return cache.get(
      cacheKey,
      async () => {
        const result = await discoverCliCommand(spec, {
          ...deps,
          env: effectiveEnv,
        });
        const warnings = [...result.warnings];
        if (result.matchedCommandName && config.fallbackCommandWarning) {
          const warning = config.fallbackCommandWarning(result.matchedCommandName);
          if (warning) warnings.push(warning);
        }
        return {
          providerId: result.providerId,
          installed: result.installed,
          commandSource: result.commandSource,
          commandDisplay: result.commandDisplay,
          versionDisplay: result.versionDisplay,
          warnings,
          resolvedCommand: result.resolvedCommand,
          matchedCommandName: result.matchedCommandName,
        };
      },
      { forceRefresh: options?.forceRefresh },
    );
  }

  function fingerprintFor(discovery: {
    installed: boolean;
    commandSource: string;
    commandDisplay?: string;
    versionDisplay?: string;
  }): string {
    return buildProviderConfigFingerprint(config.id, [
      discovery.installed ? "installed" : "missing",
      discovery.commandSource,
      discovery.commandDisplay,
      discovery.versionDisplay,
    ]);
  }

  const extractOutputText = config.extractOutputText ?? extractCliOutputText;

  const baseAdapter: AiRuntimeProvider = {
    id: config.id,
    label: config.label,
    kind: "agent_cli",
    capabilities: config.capabilities,

    async discover(
      options?: ProviderDiscoveryOptions,
    ): Promise<ProviderDiscovery> {
      const effectiveEnv = resolveEffectiveEnv();
      if (config.requireLocalhostOnly && isHostedProductionEnv(effectiveEnv)) {
        return {
          providerId: config.id,
          installed: false,
          commandSource: "missing",
          warnings: [productionRejectedMessage(config.label)],
        };
      }

      const result = await runDiscovery(options);
      return {
        providerId: result.providerId,
        installed: result.installed,
        commandSource: result.commandSource,
        commandDisplay: result.commandDisplay,
        versionDisplay: result.versionDisplay,
        warnings: result.warnings,
      };
    },

    async getStatus(
      options?: ProviderDiscoveryOptions,
    ): Promise<ProviderStatus> {
      const effectiveEnv = resolveEffectiveEnv();
      if (config.requireLocalhostOnly && isHostedProductionEnv(effectiveEnv)) {
        return {
          providerId: config.id,
          status: "blocked",
          authState: "not_checked",
          smokeState: resolveProviderSmokeState(
            config.id,
            buildProviderConfigFingerprint(config.id, ["production_rejected"]),
          ),
          message: productionRejectedMessage(config.label),
          suggestedFix: productionRejectedFix(config.label),
          capabilities: [...config.capabilities],
          sanitizedDetails: {
            commandDetected: null,
            localOnly: true,
            productionRejected: true,
          },
        };
      }

      const discovery = await runDiscovery(options);
      const fingerprint = fingerprintFor(discovery);
      const smokeState = resolveProviderSmokeState(config.id, fingerprint);

      if (!discovery.installed) {
        return {
          providerId: config.id,
          status: "missing",
          authState: "not_checked",
          smokeState,
          message: `${config.label} was not found on PATH.`,
          suggestedFix: config.installHint,
          capabilities: [...config.capabilities],
          sanitizedDetails: {
            commandDetected: null,
          },
        };
      }

      if (smokeState === "passed") {
        return {
          providerId: config.id,
          status: "ready",
          authState: "signed_in",
          smokeState,
          message: `${config.label} is installed and passed the latest smoke test.`,
          suggestedFix:
            discovery.warnings.length > 0 ? discovery.warnings[0] : undefined,
          capabilities: [...config.capabilities],
          sanitizedDetails: {
            commandDetected: discovery.commandDisplay ?? null,
          },
        };
      }

      if (smokeState === "failed") {
        const lastSmoke = getProviderSmokeTest(config.id);
        const permissionBlocked =
          lastSmoke?.errorCategory === "permission_required";
        return {
          providerId: config.id,
          status: permissionBlocked ? "blocked" : "failed",
          authState: "unknown",
          smokeState,
          message: permissionBlocked
            ? `${config.label} is installed, but requires non-interactive permission approval.`
            : `${config.label} is installed, but the last smoke test failed.`,
          suggestedFix: permissionBlocked
            ? "Grant or approve non-interactive CLI permissions, then run Test again."
            : (config.failedSmokeFixHint ??
              "Open Login or check CLI credentials, then run Test again."),
          capabilities: [...config.capabilities],
          sanitizedDetails: {
            commandDetected: discovery.commandDisplay ?? null,
          },
        };
      }

      return {
        providerId: config.id,
        status: "installed",
        authState: "not_checked",
        smokeState,
        message: `${config.label} is installed locally. Run Test to verify authentication and headless output.`,
        suggestedFix:
          discovery.warnings.length > 0 ? discovery.warnings[0] : undefined,
        capabilities: [...config.capabilities],
        sanitizedDetails: {
          commandDetected: discovery.commandDisplay ?? null,
        },
      };
    },

    async test(): Promise<SmokeTestResult> {
      const effectiveEnv = resolveEffectiveEnv();
      const testedAt = new Date().toISOString();

      if (config.requireLocalhostOnly && isHostedProductionEnv(effectiveEnv)) {
        return {
          providerId: config.id,
          ok: false,
          status: "blocked",
          errorCategory: "policy_blocked",
          message: productionRejectedMessage(config.label),
          testedAt,
          configFingerprint: buildProviderConfigFingerprint(config.id, [
            "production_rejected",
          ]),
        };
      }

      const discovery = await runDiscovery({ forceRefresh: true });
      const fingerprint = fingerprintFor(discovery);

      if (!discovery.installed || !discovery.resolvedCommand) {
        return rememberProviderSmokeTest(
          {
            providerId: config.id,
            ok: false,
            status: "failed",
            errorCategory: "missing_executable",
            message: `${config.label} executable was not found. ${config.installHint}`,
            testedAt,
            configFingerprint: fingerprint,
          },
          effectiveEnv,
        );
      }

      const matched =
        discovery.matchedCommandName ??
        discovery.commandDisplay ??
        config.pathCommands[0];
      const args = config.buildSmokeArgs(matched, SMOKE_TEST_PROMPT);
      const childEnv: NodeJS.ProcessEnv = {
        ...buildSanitizedCliEnv(config.id, effectiveEnv),
        ...config.extraChildEnv,
      };

      const proc = await runSmokeProcess(discovery.resolvedCommand, args, {
        env: childEnv,
        timeoutMs: DEFAULT_SMOKE_TIMEOUT_MS,
      });

      if (proc.timedOut) {
        return rememberProviderSmokeTest(
          {
            providerId: config.id,
            ok: false,
            status: "timeout",
            errorCategory: "timeout",
            message: `${config.label} timed out before returning a response.`,
            testedAt,
            configFingerprint: fingerprint,
          },
          effectiveEnv,
        );
      }

      if (proc.error || proc.code !== 0) {
        const rawFailure =
          proc.error ||
          [proc.stderr, proc.stdout].filter(Boolean).join("\n") ||
          `${config.label} exited with code ${proc.code}.`;
        const classified = categorizeSmokeFailure({
          rawOutput: rawFailure,
        });
        return rememberProviderSmokeTest(
          {
            providerId: config.id,
            ok: false,
            status: classified.status,
            errorCategory: classified.category,
            message:
              sanitizeProviderText(rawFailure, effectiveEnv) ||
              `${config.label} smoke test failed.`,
            testedAt,
            configFingerprint: fingerprint,
          },
          effectiveEnv,
        );
      }

      let extracted = "";
      try {
        extracted = extractOutputText(proc.stdout);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return rememberProviderSmokeTest(
          {
            providerId: config.id,
            ok: false,
            status: "failed",
            errorCategory: "unknown",
            message: sanitizeProviderText(errMsg, effectiveEnv),
            testedAt,
            configFingerprint: fingerprint,
          },
          effectiveEnv,
        );
      }

      const output = sanitizeProviderText(extracted, effectiveEnv).trim();
      const combinedOutput = [proc.stderr, proc.stdout].filter(Boolean).join("\n");

      if (
        config.detectInteractivePrompt &&
        output !== "OK" &&
        isInteractivePermissionPrompt(combinedOutput)
      ) {
        return rememberProviderSmokeTest(
          {
            providerId: config.id,
            ok: false,
            status: "blocked",
            errorCategory: "permission_required",
            message:
              sanitizeProviderText(combinedOutput, effectiveEnv) ||
              `${config.label} prompted for interactive permission confirmation.`,
            testedAt,
            configFingerprint: fingerprint,
          },
          effectiveEnv,
        );
      }

      if (!output && config.extractOutputError) {
        const eventError = config.extractOutputError(proc.stdout);
        if (eventError) {
          const classified = categorizeSmokeFailure({ rawOutput: eventError });
          return rememberProviderSmokeTest(
            {
              providerId: config.id,
              ok: false,
              status: classified.status,
              errorCategory: classified.category,
              message:
                sanitizeProviderText(eventError, effectiveEnv) ||
                `${config.label} smoke test failed.`,
              testedAt,
              configFingerprint: fingerprint,
            },
            effectiveEnv,
          );
        }
      }

      const ok = output === "OK";
      return rememberProviderSmokeTest(
        {
          providerId: config.id,
          ok,
          status: ok ? "passed" : "failed",
          errorCategory: ok ? undefined : "unknown",
          message: ok
            ? `${config.label} smoke test passed.`
            : `${config.label} responded, but did not return the expected OK text.`,
          outputPreview: output || undefined,
          testedAt,
          configFingerprint: fingerprint,
        },
        effectiveEnv,
      );
    },

    async *generate(input: GenerateInput): AsyncIterable<GenerateEvent> {
      if (input.abortSignal?.aborted) {
        const abortErr = new Error(`${config.label} generation aborted.`);
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const effectiveEnv = resolveEffectiveEnv();
      if (config.requireLocalhostOnly && isHostedProductionEnv(effectiveEnv)) {
        yield {
          type: "error",
          code: "production_rejected",
          message: productionRejectedMessage(config.label),
          suggestedFix: productionRejectedFix(config.label),
        };
        return;
      }

      const discovery = await runDiscovery();
      if (!discovery.installed || !discovery.resolvedCommand) {
        throw new Error(`${config.label} is not installed. ${config.installHint}`);
      }

      const matched =
        discovery.matchedCommandName ??
        discovery.commandDisplay ??
        config.pathCommands[0];
      const fullPrompt = input.context
        ? `${input.context}\n\nUser question:\n${input.prompt}`
        : input.prompt;
      const args = config.buildSmokeArgs(matched, fullPrompt);
      const childEnv: NodeJS.ProcessEnv = {
        ...buildSanitizedCliEnv(config.id, effectiveEnv),
        ...config.extraChildEnv,
      };

      if (input.abortSignal?.aborted) {
        const abortErr = new Error(`${config.label} generation aborted.`);
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const proc = await runSmokeProcess(discovery.resolvedCommand, args, {
        env: childEnv,
        timeoutMs: input.timeoutMs || 90_000,
      });

      if (proc.timedOut) {
        throw new Error(`${config.label} timed out before returning a response.`);
      }

      if (proc.error || proc.code !== 0) {
        const rawFailure =
          proc.error ||
          [proc.stderr, proc.stdout].filter(Boolean).join("\n") ||
          `${config.label} exited with code ${proc.code}.`;
        const classified = categorizeSmokeFailure({ rawOutput: rawFailure });
        if (classified.category === "permission_required") {
          const safeDetail = sanitizeProviderText(rawFailure, effectiveEnv);
          yield {
            type: "error",
            code: "permission_required",
            message: safeDetail
              ? `${config.label} requires non-interactive permission approval: ${safeDetail}`
              : `${config.label} requires non-interactive permission approval.`,
            suggestedFix: classified.suggestedFix,
          };
          return;
        }
        throw new Error(sanitizeProviderText(rawFailure, effectiveEnv));
      }

      const combinedOutput = [proc.stderr, proc.stdout].filter(Boolean).join("\n");
      if (
        config.detectInteractivePrompt &&
        isInteractivePermissionPrompt(combinedOutput)
      ) {
        const safeDetail = sanitizeProviderText(combinedOutput, effectiveEnv);
        yield {
          type: "error",
          code: "permission_required",
          message: safeDetail
            ? `${config.label} requires non-interactive permission approval: ${safeDetail}`
            : `${config.label} requires non-interactive permission approval.`,
          suggestedFix:
            "Grant or approve non-interactive CLI permissions, then retry.",
        };
        return;
      }

      const text = extractOutputText(proc.stdout);
      if (!text && config.extractOutputError) {
        const eventError = config.extractOutputError(proc.stdout);
        if (eventError) {
          throw new Error(sanitizeProviderText(eventError, effectiveEnv));
        }
      }
      if (text) {
        yield { type: "text", text };
      }
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };

  if (config.buildLoginArgs) {
    const buildLoginArgs = config.buildLoginArgs;
    baseAdapter.openLogin = async (): Promise<LoginLaunchResult> => {
      const effectiveEnv = resolveEffectiveEnv();
      if (config.requireLocalhostOnly && isHostedProductionEnv(effectiveEnv)) {
        throw new Error(
          `${config.label} login is disabled in hosted production (production_rejected).`,
        );
      }

      const discovery = await runDiscovery({ forceRefresh: true });
      if (!discovery.installed || !discovery.resolvedCommand) {
        throw new Error(`${config.label} is not installed. ${config.installHint}`);
      }

      const matched =
        discovery.matchedCommandName ??
        discovery.commandDisplay ??
        config.pathCommands[0];
      const args = buildLoginArgs(matched);
      const childEnv = buildSanitizedCliEnv(config.id, effectiveEnv);
      launchLoginProcess(discovery.resolvedCommand, args, childEnv);

      const displayCmd = [discovery.commandDisplay ?? matched, ...args]
        .filter(Boolean)
        .join(" ");

      return sanitizeLoginLaunchResult({
        providerId: config.id,
        launched: true,
        commandDisplay: displayCmd,
        message: `Opened ${config.label} login command in a visible terminal.`,
      });
    };
  }

  return baseAdapter;
}

export function createTier1CliAdapters(
  deps: Tier1CliAdapterDeps = {},
): AiRuntimeProvider[] {
  const configs: CliAdapterConfig[] = [
    {
      id: "gemini_cli",
      label: "Gemini CLI",
      explicitEnvKey: "GEMINI_CLI_PATH",
      pathCommands: ["gemini"],
      capabilities: ["headless_text", "json_output", "local_only", "subscription_auth"],
      installHint: "Install Gemini CLI or set GEMINI_CLI_PATH in Settings.",
      buildSmokeArgs: (_matched, prompt) => ["-p", prompt],
      buildLoginArgs: () => [],
    },
    {
      id: "codex_cli",
      label: "Codex CLI",
      explicitEnvKey: "CODEX_CLI_PATH",
      pathCommands: ["codex"],
      capabilities: ["headless_text", "local_only", "subscription_auth", "api_key_auth"],
      installHint: "Install Codex CLI or set CODEX_CLI_PATH in Settings.",
      buildSmokeArgs: (_matched, prompt) => [
        "exec",
        "--sandbox",
        "read-only",
        prompt,
      ],
      buildLoginArgs: () => ["login"],
    },
    {
      id: "kiro_cli",
      label: "Kiro CLI",
      explicitEnvKey: "KIRO_CLI_PATH",
      pathCommands: ["kiro-cli", "kiro"],
      capabilities: ["headless_text", "local_only", "api_key_auth"],
      installHint: "Install Kiro CLI (kiro-cli or kiro) or set KIRO_CLI_PATH in Settings.",
      buildSmokeArgs: (_matched, prompt) => ["chat", "--no-interactive", prompt],
      buildLoginArgs: () => ["login"],
      fallbackCommandWarning: (matched) =>
        matched === "kiro"
          ? "Detected `kiro` instead of `kiro-cli`; verify headless smoke test before setting active."
          : null,
    },
    {
      id: "copilot_cli",
      label: "GitHub Copilot CLI",
      explicitEnvKey: "COPILOT_CLI_PATH",
      pathCommands: ["copilot", "gh"],
      capabilities: ["headless_text", "local_only", "subscription_auth"],
      installHint: "Install GitHub Copilot CLI (`copilot` or `gh copilot`) or set COPILOT_CLI_PATH.",
      buildSmokeArgs: (matched, prompt) =>
        matched === "gh" ? ["copilot", "-p", prompt] : ["-p", prompt],
      buildLoginArgs: (matched) =>
        matched === "gh" ? ["auth", "login"] : ["login"],
      fallbackCommandWarning: (matched) =>
        matched === "gh"
          ? "Detected GitHub CLI (`gh`); standalone `copilot` command was not found on PATH."
          : null,
    },
    {
      id: "qwen_cli",
      label: "Qwen Code",
      explicitEnvKey: "QWEN_CLI_PATH",
      pathCommands: ["qwen"],
      capabilities: ["headless_text", "json_output", "local_only", "subscription_auth"],
      installHint: "Install Qwen Code CLI or set QWEN_CLI_PATH in Settings.",
      buildSmokeArgs: (_matched, prompt) => ["-p", prompt],
      buildLoginArgs: () => [],
    },
  ];

  return configs.map((config) => createCliAdapter(config, deps));
}

/** Create Tier-2 open-source local CLI adapters (OpenCode and Aider). */
export function createTier2CliAdapters(
  deps: Tier1CliAdapterDeps = {},
): AiRuntimeProvider[] {
  const configs: CliAdapterConfig[] = [
    {
      id: "opencode_cli",
      label: "OpenCode",
      explicitEnvKey: "OPENCODE_CLI_PATH",
      pathCommands: ["opencode"],
      capabilities: ["headless_text", "json_output", "local_only"],
      installHint:
        "Install OpenCode CLI (`opencode`) or set OPENCODE_CLI_PATH in Settings.",
      requireLocalhostOnly: true,
      failedSmokeFixHint:
        "Open Login or configure a provider inside OpenCode, then run Test again.",
      buildSmokeArgs: (_matched, prompt) => ["run", "--format", "json", prompt],
      buildLoginArgs: () => ["auth", "login"],
      extractOutputText: extractOpenCodeNdjsonText,
      extractOutputError: extractOpenCodeNdjsonError,
    },
    {
      id: "aider_cli",
      label: "Aider",
      explicitEnvKey: "AIDER_CLI_PATH",
      pathCommands: ["aider"],
      capabilities: ["headless_text", "local_only", "file_tools"],
      installHint:
        "Install Aider CLI (`aider`) or set AIDER_CLI_PATH in Settings.",
      requireLocalhostOnly: true,
      failedSmokeFixHint:
        "Configure Aider provider API keys or .aider.conf.yml, then run Test again.",
      buildSmokeArgs: (_matched, prompt) =>
        assertSafeAiderArgs([
          "--message",
          prompt,
          "--no-auto-commits",
          "--dry-run",
          "--no-git",
        ]),
      detectInteractivePrompt: true,
    },
  ];

  return configs.map((config) => createCliAdapter(config, deps));
}

/** Create Tier-3 CLI adapters (Cursor Agent, Continue CLI, Goose, and Cline). */
export function createTier3CliAdapters(
  deps: Tier1CliAdapterDeps = {},
): AiRuntimeProvider[] {
  const configs: CliAdapterConfig[] = [
    {
      id: "cursor_agent_cli",
      label: "Cursor Agent",
      explicitEnvKey: "CURSOR_AGENT_CLI_PATH",
      knownInstallPaths: (env, platform) => {
        if (platform === "win32") {
          const localAppData = env.LOCALAPPDATA?.trim();
          if (!localAppData) return [];
          return [
            path.win32.join(localAppData, "cursor-agent", "cursor-agent.ps1"),
            path.win32.join(localAppData, "cursor-agent", "cursor-agent.cmd"),
          ];
        }
        const home = env.HOME?.trim();
        if (!home) return [];
        return [path.posix.join(home, ".local", "bin", "cursor-agent")];
      },
      pathCommands: ["cursor-agent"],
      capabilities: [
        "headless_text",
        "json_output",
        "local_only",
        "subscription_auth",
        "api_key_auth",
      ],
      installHint:
        "Install Cursor Agent CLI (`cursor-agent`) or set CURSOR_AGENT_CLI_PATH in Settings.",
      requireLocalhostOnly: true,
      failedSmokeFixHint:
        "Run `cursor-agent login` (or set CURSOR_API_KEY locally), then run Test again.",
      buildSmokeArgs: (_matched, prompt) =>
        assertSafeCursorAgentArgs([
          "--print",
          "--mode",
          "ask",
          "--output-format",
          "json",
          prompt,
        ]),
      buildLoginArgs: () => ["login"],
      extractOutputText: extractCursorAgentJsonText,
      extractOutputError: extractCursorAgentJsonError,
      detectInteractivePrompt: true,
    },
    {
      id: "continue_cli",
      label: "Continue CLI",
      explicitEnvKey: "CONTINUE_CLI_PATH",
      pathCommands: ["cn"],
      capabilities: [
        "headless_text",
        "json_output",
        "local_only",
        "subscription_auth",
        "api_key_auth",
      ],
      installHint:
        "Install Continue CLI (`cn`) or set CONTINUE_CLI_PATH in Settings.",
      requireLocalhostOnly: true,
      failedSmokeFixHint:
        "Run `cn login` (or set CONTINUE_API_KEY locally), then run Test again.",
      buildSmokeArgs: (_matched, prompt) =>
        assertSafeContinueArgs(["-p", prompt, "--readonly", "--format", "json"]),
      buildLoginArgs: () => ["login"],
      extractOutputText: extractCursorAgentJsonText,
      extractOutputError: extractCursorAgentJsonError,
      detectInteractivePrompt: true,
    },
    {
      id: "goose_cli",
      label: "Goose",
      explicitEnvKey: "GOOSE_CLI_PATH",
      pathCommands: ["goose"],
      capabilities: [
        "headless_text",
        "json_output",
        "local_only",
        "api_key_auth",
      ],
      installHint:
        "Install Goose CLI (`goose`) or set GOOSE_CLI_PATH in Settings.",
      requireLocalhostOnly: true,
      extraChildEnv: { GOOSE_MODE: "chat" },
      failedSmokeFixHint:
        "Run `goose configure` to set up a local provider, then run Test again.",
      buildSmokeArgs: (_matched, prompt) =>
        assertSafeGooseArgs([
          "run",
          "--no-session",
          "--output-format",
          "json",
          "--text",
          prompt,
        ]),
      buildLoginArgs: () => ["configure"],
      extractOutputText: extractCursorAgentJsonText,
      extractOutputError: extractCursorAgentJsonError,
      detectInteractivePrompt: true,
    },
    {
      id: "cline_cli",
      label: "Cline",
      explicitEnvKey: "CLINE_CLI_PATH",
      pathCommands: ["cline"],
      capabilities: [
        "headless_text",
        "json_output",
        "local_only",
        "subscription_auth",
        "api_key_auth",
      ],
      installHint:
        "Install Cline CLI (`cline`) or set CLINE_CLI_PATH in Settings.",
      requireLocalhostOnly: true,
      failedSmokeFixHint:
        "Run `cline auth` to configure a provider locally, then run Test again.",
      buildSmokeArgs: (_matched, prompt) =>
        assertSafeClineArgs([
          "--plan",
          "--json",
          "--auto-approve",
          "false",
          prompt,
        ]),
      buildLoginArgs: () => ["auth"],
      extractOutputText: extractCursorAgentJsonText,
      extractOutputError: extractCursorAgentJsonError,
      detectInteractivePrompt: true,
    },
  ];

  return configs.map((config) => createCliAdapter(config, deps));
}
