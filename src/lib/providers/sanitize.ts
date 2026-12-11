import os from "node:os";
import { sanitizeClaudeDisplayText } from "@/lib/claude/discovery";
import type {
  AiProviderKind,
  LoginLaunchResult,
  ProviderCommandSource,
  PublicProviderOutput,
  PublicProviderSummary,
  SmokeTestResult,
} from "@/lib/providers/types";

const SENSITIVE_KEY_PATTERN =
  /^(?:email|mail|account|account_?id|account_?name|org|org_?id|org_?name|organization|tenant|tenant_?id|tenant_?name|user|user_?id|username|login|token|access_?token|refresh_?token|session_?token|id_?token|api_?key|secret|secret_?key|password|passwd|authorization|auth_?header|cookie|credentials|token_?path|config_?path|auth_?path|home_?dir|home_?path|profile_?dir|profile_?path)$/i;

const PROVIDER_PROFILE_DIR_PATTERN =
  /(~|\/home\/[^/\s"']+|\/Users\/[^/\s"']+|[A-Za-z]:\\Users\\[^\\\s"']+)([\\/]\.(?:claude-profiles|claude|gemini|codex|kiro|copilot|qwen|opencode|aider|cursor|continue|goose|cline|config[\\/][^\\/\s"']+|local[\\/]share[\\/][^\\/\s"']+))([\\/][^\\/\s\r\n"']+)/gi;

const TOKEN_FILE_PATTERN =
  /\b(?:credentials|auth|token|tokens|session|sessions|oauth[^\\/\s"']*)\.(?:json|yaml|yml|toml|txt|ini|env)\b/gi;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const MAX_SANITIZED_TEXT_LENGTH = 4_000;

export function sanitizeProviderText(
  value: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string {
  const homeCandidates = [env.USERPROFILE, env.HOME, os.homedir()]
    .filter((candidate): candidate is string => Boolean(candidate))
    .sort((a, b) => b.length - a.length);

  let sanitized = value
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_CHAR_PATTERN, "");

  sanitized = sanitizeClaudeDisplayText(sanitized, env);

  for (const home of homeCandidates) {
    sanitized = sanitized.replace(new RegExp(escapeRegExp(home), "gi"), "~");
  }

  sanitized = sanitized
    // Redact Linux / macOS / Windows home paths with embedded usernames
    .replace(/\/home\/[^/\s\r\n"']+/gi, "~")
    .replace(/\/Users\/[^/\s\r\n"']+/gi, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s\r\n"']+/gi, "~")
    // Redact embedded credentials in URLs
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@")
    // Redact secret query parameters
    .replace(
      /([?&](?:api[_-]?key|token|key|secret|access_token)=)[^&\s"'<>]+/gi,
      "$1[redacted]",
    )
    // Redact provider profile/config sub-paths
    .replace(PROVIDER_PROFILE_DIR_PATTERN, (_match, _home, dir: string, sub: string) => {
      const sep = sub.includes("\\") ? "\\" : "/";
      return `~${dir}${sep}<hidden>`;
    })
    // Redact Windows AppData cursor-agent / Cursor sub-paths (also works if %USERPROFILE% was folded to ~)
    .replace(
      /(~|[A-Za-z]:\\Users\\[^\\\s"']+)([\\/]AppData[\\/](?:Local|Roaming)[\\/](?:cursor-agent|Cursor))([\\/][^\s\r\n"']+)/gi,
      (_match, _home, dir: string, sub: string) => {
        const sep = sub.includes("\\") ? "\\" : "/";
        return `~${dir}${sep}<hidden>`;
      },
    )
    // Redact JWTs
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      "[redacted-jwt]",
    )
    // Redact common API key & token formats
    .replace(
      /\b(?:sk-[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]{10,}|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]+|pandev_[A-Za-z0-9._-]+|litellm_[A-Za-z0-9._-]+|or-[A-Za-z0-9._-]{8,}|gsk_[A-Za-z0-9_-]{10,}|xai-[A-Za-z0-9_-]{10,}|hf_[A-Za-z0-9_-]{10,}|nvapi-[A-Za-z0-9_-]{10,}|crsr_[A-Za-z0-9_-]{10,})\b/gi,
      "[redacted-api-key]",
    )
    // Redact explicit env-style secret assignments
    .replace(
      /\b([A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|AUTH_TOKEN))\s*=\s*[^\s\r\n"']+/g,
      "$1=[redacted]",
    )
    // Redact Authorization / x-api-key headers
    .replace(/\b(Authorization|x-api-key|api-key)\s*:\s*[^\r\n]+/gi, "$1: [redacted]")
    // Redact Bearer / Basic tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._+/=-]+/gi, "$1 [redacted]")
    // Redact identity/org/tenant fields in text output
    .replace(
      /\b(Organization|Org|Org\s*ID|Tenant|Tenant\s*ID|Account|Account\s*ID|Email|User|Username|Login)\s*[:=]\s*[^\r\n,;]+/gi,
      "$1: [redacted]",
    )
    // Redact common org/tenant ID formats
    .replace(/\b(?:org_[A-Za-z0-9_-]{4,}|tenant_[A-Za-z0-9_-]{4,})\b/gi, "[redacted-org]")
    // Redact auth/token filenames
    .replace(TOKEN_FILE_PATTERN, "[redacted-auth-file]")
    .replace(/\b\.netrc\b/gi, "[redacted-auth-file]")
    .trim();

  if (sanitized.length > MAX_SANITIZED_TEXT_LENGTH) {
    return `${sanitized.slice(0, MAX_SANITIZED_TEXT_LENGTH)}...`;
  }
  return sanitized;
}

function sanitizeUnknown(
  value: unknown,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  depth = 0,
): unknown {
  if (depth > 8) return "[truncated]";
  if (value === null || value === undefined) return value;

  if (typeof value === "string") {
    return sanitizeProviderText(value, env);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeProviderText(value.message, env),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUnknown(item, env, depth + 1));
  }
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] = "[redacted]";
      } else {
        output[key] = sanitizeUnknown(entry, env, depth + 1);
      }
    }
    return output;
  }

  return String(value);
}

export function sanitizeProviderValue(
  value: unknown,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): PublicProviderOutput {
  return {
    safe: true,
    value: sanitizeUnknown(value, env, 0),
  };
}

export function sanitizeProviderDetails(
  details: Record<string, string | number | boolean | null> | undefined,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): Record<string, string | number | boolean | null> | undefined {
  if (!details) return undefined;
  const output: Record<string, string | number | boolean | null> = {};
  for (const [key, entry] of Object.entries(details)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = "[redacted]";
    } else if (typeof entry === "string") {
      output[key] = sanitizeProviderText(entry, env);
    } else {
      output[key] = entry;
    }
  }
  return output;
}

export function getCommandSourceLabel(
  source: ProviderCommandSource,
  kind: AiProviderKind,
): string {
  if (kind === "api_direct") {
    return source === "server" ? "API key present" : "API key missing";
  }
  if (kind === "api_gateway") {
    return source === "server" ? "Endpoint configured" : "Not configured";
  }
  if (kind === "local_model_server") {
    return source === "server" ? "Local server reachable" : "Not reachable";
  }

  switch (source) {
    case "explicit":
      return "Configured command path";
    case "known_path":
      return "Installed from native location";
    case "path":
      return "Installed from PATH";
    case "server":
      return "Endpoint configured";
    case "missing":
    default:
      return "Not found";
  }
}

export function sanitizeSmokeTestResult(
  result: SmokeTestResult,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): SmokeTestResult {
  const preview = result.outputPreview
    ? sanitizeProviderText(result.outputPreview, env).slice(0, 200)
    : undefined;
  return {
    ...result,
    message: sanitizeProviderText(result.message, env),
    outputPreview: preview || undefined,
  };
}

export function sanitizeLoginLaunchResult(
  result: LoginLaunchResult,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): LoginLaunchResult {
  return {
    ...result,
    commandDisplay: sanitizeProviderText(result.commandDisplay, env),
    message: result.message
      ? sanitizeProviderText(result.message, env)
      : undefined,
  };
}

export function sanitizeProviderSummary(
  summary: PublicProviderSummary,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): PublicProviderSummary {
  return {
    ...summary,
    commandSourceLabel: sanitizeProviderText(summary.commandSourceLabel, env),
    commandDisplay: summary.commandDisplay
      ? sanitizeProviderText(summary.commandDisplay, env)
      : undefined,
    versionDisplay: summary.versionDisplay
      ? sanitizeProviderText(summary.versionDisplay, env)
      : undefined,
    message: sanitizeProviderText(summary.message, env),
    suggestedFix: summary.suggestedFix
      ? sanitizeProviderText(summary.suggestedFix, env)
      : undefined,
    warnings: summary.warnings.map((w) => sanitizeProviderText(w, env)),
    sanitizedDetails: sanitizeProviderDetails(summary.sanitizedDetails, env),
    lastSmokeTest: summary.lastSmokeTest
      ? sanitizeSmokeTestResult(summary.lastSmokeTest, env)
      : summary.lastSmokeTest,
  };
}
