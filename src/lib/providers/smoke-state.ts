import { scryptSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeSmokeTestResult } from "@/lib/providers/sanitize";
import type {
  ProviderSmokeState,
  SmokeTestFailureCategory,
  SmokeTestResult,
} from "@/lib/providers/types";

export const SMOKE_TEST_PROMPT = "Reply exactly: OK";

const SMOKE_STATE_CACHE_PATH = path.join(
  process.cwd(),
  ".next",
  "cache",
  "provider-smoke-state.json",
);

const globalSmokeState = globalThis as typeof globalThis & {
  __PROVIDER_SMOKE_STATES?: Record<string, SmokeTestResult>;
};

function readSmokeStateMap(): Record<string, SmokeTestResult> {
  if (globalSmokeState.__PROVIDER_SMOKE_STATES) {
    return globalSmokeState.__PROVIDER_SMOKE_STATES;
  }

  try {
    const raw = fs.readFileSync(SMOKE_STATE_CACHE_PATH, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const sanitized: Record<string, SmokeTestResult> = {};
      for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as SmokeTestResult).providerId === "string" &&
          typeof (entry as SmokeTestResult).ok === "boolean" &&
          typeof (entry as SmokeTestResult).testedAt === "string"
        ) {
          sanitized[id] = sanitizeSmokeTestResult(entry as SmokeTestResult);
        }
      }
      globalSmokeState.__PROVIDER_SMOKE_STATES = sanitized;
      return sanitized;
    }
  } catch {
    /* Cache file may not exist yet */
  }

  globalSmokeState.__PROVIDER_SMOKE_STATES = {};
  return globalSmokeState.__PROVIDER_SMOKE_STATES;
}

function writeSmokeStateMap(map: Record<string, SmokeTestResult>): void {
  globalSmokeState.__PROVIDER_SMOKE_STATES = map;
  try {
    fs.mkdirSync(path.dirname(SMOKE_STATE_CACHE_PATH), { recursive: true });
    fs.writeFileSync(
      SMOKE_STATE_CACHE_PATH,
      `${JSON.stringify(map, null, 2)}\n`,
      "utf-8",
    );
  } catch {
    /* Best-effort persistence for sanitized smoke state */
  }
}

const CONFIG_FINGERPRINT_SALT = "aissistlab-provider-config-v1";
const configFingerprintCache = new Map<string, string>();

export function buildProviderConfigFingerprint(
  providerId: string,
  parts: readonly (string | undefined | null)[],
): string {
  const material = [providerId, ...parts.map((part) => part?.trim() ?? "")].join(
    "|",
  );
  const cached = configFingerprintCache.get(material);
  if (cached) {
    return cached;
  }
  const digest = scryptSync(material, CONFIG_FINGERPRINT_SALT, 8).toString(
    "hex",
  );
  configFingerprintCache.set(material, digest);
  return digest;
}

export function rememberProviderSmokeTest(
  result: SmokeTestResult,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): SmokeTestResult {
  const sanitized = sanitizeSmokeTestResult(result, env);
  const map = { ...readSmokeStateMap(), [sanitized.providerId]: sanitized };
  writeSmokeStateMap(map);
  return sanitized;
}

export function getProviderSmokeTest(
  providerId: string,
): SmokeTestResult | null {
  return readSmokeStateMap()[providerId] ?? null;
}

export function resolveProviderSmokeState(
  providerId: string,
  currentFingerprint: string,
): ProviderSmokeState {
  const last = getProviderSmokeTest(providerId);
  if (!last) return "not_run";
  if (last.configFingerprint && last.configFingerprint !== currentFingerprint) {
    return "stale";
  }
  return last.ok ? "passed" : "failed";
}

export function clearProviderSmokeStates(): void {
  globalSmokeState.__PROVIDER_SMOKE_STATES = {};
  try {
    fs.rmSync(SMOKE_STATE_CACHE_PATH, { force: true });
  } catch {
    /* Best-effort cleanup */
  }
}

export interface SmokeFailureClassificationInput {
  timedOut?: boolean;
  missingExecutable?: boolean;
  httpStatus?: number;
  rawOutput?: string;
}

export interface SmokeFailureClassification {
  category: SmokeTestFailureCategory;
  status: SmokeTestResult["status"];
  suggestedFix: string;
}

const INTERACTIVE_PERMISSION_PROMPT_RE =
  /permission|approval required|consent required|interactive mode|tty required|not a tty|eof when reading a line|eoferror|confirm before|sandbox|trust this directory|\(y\)es\/\(n\)o|\[y\/n\]|add\s+.+\s+to the chat\?|create new file\?|run shell command\?/i;

export function isInteractivePermissionPrompt(rawOutput: string): boolean {
  return INTERACTIVE_PERMISSION_PROMPT_RE.test(rawOutput);
}

export function categorizeSmokeFailure(
  input: SmokeFailureClassificationInput,
): SmokeFailureClassification {
  const text = (input.rawOutput ?? "").toLowerCase();

  if (
    input.missingExecutable ||
    /\benoent\b|command not found|not recognized as an internal or external command|cannot find the path|no such file or directory/i.test(
      text,
    )
  ) {
    return {
      category: "missing_executable",
      status: "failed",
      suggestedFix: "Install the CLI or set the provider command path in Settings.",
    };
  }

  if (
    input.timedOut ||
    /\betimedout\b|timed out|timeout|aborterror/i.test(text)
  ) {
    return {
      category: "timeout",
      status: "timeout",
      suggestedFix:
        "The provider did not finish within the configured timeout. Try again or check local connectivity.",
    };
  }

  if (
    input.httpStatus === 403 ||
    /policy|enterprise|organization disabled|disabled by admin|account suspended|forbidden|access denied|not enabled for your org/i.test(
      text,
    )
  ) {
    return {
      category: "policy_blocked",
      status: "blocked",
      suggestedFix:
        "This provider account or organization disabled the required CLI or API access.",
    };
  }

  if (
    input.httpStatus === 401 ||
    /unauthorized|not logged in|not signed in|login required|authentication required|invalid api key|missing api key|please log in|auth login|unauthenticated|expired token|credentials not found/i.test(
      text,
    )
  ) {
    return {
      category: "not_signed_in",
      status: "failed",
      suggestedFix: "Open Login or configure provider credentials, then run Test again.",
    };
  }

  if (isInteractivePermissionPrompt(text)) {
    return {
      category: "permission_required",
      status: "blocked",
      suggestedFix:
        "Grant or approve non-interactive CLI permissions, then run Test again.",
    };
  }

  return {
    category: "unknown",
    status: "failed",
    suggestedFix: "Check provider installation and credentials, then retry Test.",
  };
}

const CONFLICTING_SECRETS_BY_PROVIDER: Record<string, readonly string[]> = {
  claude_code_cli: [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "PANDEV_API_KEY",
    "OPENROUTER_API_KEY",
    "LITELLM_API_KEY",
  ],
  gemini_cli: [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "PANDEV_API_KEY",
    "OPENROUTER_API_KEY",
    "LITELLM_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "KIRO_API_KEY",
  ],
  codex_cli: [
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "PANDEV_API_KEY",
    "OPENROUTER_API_KEY",
    "LITELLM_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "KIRO_API_KEY",
  ],
  kiro_cli: [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "PANDEV_API_KEY",
    "OPENROUTER_API_KEY",
    "LITELLM_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
  ],
  copilot_cli: [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "PANDEV_API_KEY",
    "OPENROUTER_API_KEY",
    "LITELLM_API_KEY",
    "KIRO_API_KEY",
  ],
  qwen_cli: [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "PANDEV_API_KEY",
    "OPENROUTER_API_KEY",
    "LITELLM_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "KIRO_API_KEY",
  ],
  opencode_cli: [
    "PANDEV_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "KIRO_API_KEY",
  ],
  aider_cli: [
    "PANDEV_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "KIRO_API_KEY",
  ],
  cursor_agent_cli: [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "PANDEV_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "KIRO_API_KEY",
    "GROK_BUILD_API_KEY",
  ],
  continue_cli: [
    "PANDEV_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "KIRO_API_KEY",
    "GROK_BUILD_API_KEY",
  ],
  goose_cli: [
    "PANDEV_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "KIRO_API_KEY",
    "GROK_BUILD_API_KEY",
  ],
  cline_cli: [
    "PANDEV_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
    "KIRO_API_KEY",
    "GROK_BUILD_API_KEY",
  ],
};

export function buildSanitizedCliEnv(
  providerId: string,
  baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv } as NodeJS.ProcessEnv;
  const keysToStrip = CONFLICTING_SECRETS_BY_PROVIDER[providerId] ?? [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "PANDEV_API_KEY",
  ];

  for (const key of keysToStrip) {
    delete env[key];
  }

  return env;
}
