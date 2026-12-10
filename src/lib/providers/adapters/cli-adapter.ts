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

interface Tier1CliAdapterConfig {
  id: string;
  label: string;
  explicitEnvKey: ProviderRuntimeKey;
  pathCommands: readonly string[];
  versionArgs?: readonly string[];
  capabilities: readonly ProviderCapability[];
  installHint: string;
  buildSmokeArgs: (matchedCommand: string, prompt: string) => string[];
  buildLoginArgs: (matchedCommand: string) => string[];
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
const CLI_ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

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

function createTier1CliAdapter(
  config: Tier1CliAdapterConfig,
  deps: Tier1CliAdapterDeps = {},
): AiRuntimeProvider {
  const spec: CliDiscoverySpec = {
    providerId: config.id,
    explicitEnvKey: config.explicitEnvKey,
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

  return {
    id: config.id,
    label: config.label,
    kind: "agent_cli",
    capabilities: config.capabilities,

    async discover(
      options?: ProviderDiscoveryOptions,
    ): Promise<ProviderDiscovery> {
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
        return {
          providerId: config.id,
          status: "failed",
          authState: "unknown",
          smokeState,
          message: `${config.label} is installed, but the last smoke test failed.`,
          suggestedFix: "Open Login or check CLI credentials, then run Test again.",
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

    async openLogin(): Promise<LoginLaunchResult> {
      const discovery = await runDiscovery({ forceRefresh: true });
      if (!discovery.installed || !discovery.resolvedCommand) {
        throw new Error(`${config.label} is not installed. ${config.installHint}`);
      }

      const matched = discovery.matchedCommandName ?? discovery.commandDisplay ?? config.pathCommands[0];
      const args = config.buildLoginArgs(matched);
      const childEnv = buildSanitizedCliEnv(config.id, resolveEffectiveEnv());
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
    },

    async test(): Promise<SmokeTestResult> {
      const effectiveEnv = resolveEffectiveEnv();
      const discovery = await runDiscovery({ forceRefresh: true });
      const fingerprint = fingerprintFor(discovery);
      const testedAt = new Date().toISOString();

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
      const childEnv = buildSanitizedCliEnv(config.id, effectiveEnv);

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

      const extracted = extractCliOutputText(proc.stdout);
      const output = sanitizeProviderText(extracted, effectiveEnv).trim();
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
      const childEnv = buildSanitizedCliEnv(config.id, effectiveEnv);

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
        throw new Error(sanitizeProviderText(rawFailure, effectiveEnv));
      }

      const text = extractCliOutputText(proc.stdout);
      if (text) {
        yield { type: "text", text };
      }
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}

export function createTier1CliAdapters(
  deps: Tier1CliAdapterDeps = {},
): AiRuntimeProvider[] {
  const configs: Tier1CliAdapterConfig[] = [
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

  return configs.map((config) => createTier1CliAdapter(config, deps));
}
