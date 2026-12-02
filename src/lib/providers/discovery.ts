import fs from "node:fs/promises";
import path from "node:path";
import { expandUserPath } from "@/lib/claude/discovery";
import { commandExists, runProcess, type ProcessResult } from "@/lib/rag/claude-cli-process";
import { sanitizeProviderText } from "@/lib/providers/sanitize";
import type { ProviderCommandSource, ProviderDiscovery } from "@/lib/providers/types";

export interface CliDiscoverySpec {
  providerId: string;
  explicitEnvKey?: string;
  knownInstallPaths?: (
    env: NodeJS.ProcessEnv | Record<string, string | undefined>,
    platform: NodeJS.Platform,
  ) => string[];
  pathCommands: readonly string[];
  versionArgs?: readonly string[];
  versionTimeoutMs?: number;
}

export interface CliDiscoveryDeps {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  fileExists?: (filePath: string) => Promise<boolean>;
  commandOnPath?: (command: string) => Promise<boolean>;
  runVersionCommand?: (
    command: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<ProcessResult>;
}

const DEFAULT_VERSION_TIMEOUT_MS = 4_000;
const MAX_VERSION_DISPLAY_LENGTH = 120;

async function defaultFileExists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function defaultCommandOnPath(command: string): Promise<boolean> {
  return commandExists(command);
}

async function defaultRunVersionCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<ProcessResult> {
  return runProcess(command, args, { timeoutMs });
}

function summarizeVersionOutput(
  result: ProcessResult,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string | undefined {
  if (result.code !== 0) return undefined;
  const raw = (result.stdout || result.stderr || "").trim();
  if (!raw) return undefined;

  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return undefined;

  const sanitized = sanitizeProviderText(firstLine, env);
  if (!sanitized) return undefined;

  return sanitized.length > MAX_VERSION_DISPLAY_LENGTH
    ? `${sanitized.slice(0, MAX_VERSION_DISPLAY_LENGTH - 3)}...`
    : sanitized;
}

function safeCommandDisplay(
  command: string,
  source: Exclude<ProviderCommandSource, "missing">,
): string {
  if (source === "path") {
    return path.basename(command);
  }
  const base = path.basename(command);
  return source === "known_path" ? base : base;
}

export async function discoverCliCommand(
  spec: CliDiscoverySpec,
  deps: CliDiscoveryDeps = {},
): Promise<ProviderDiscovery & { resolvedCommand?: string; matchedCommandName?: string }> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const fileExists = deps.fileExists ?? defaultFileExists;
  const commandOnPath = deps.commandOnPath ?? defaultCommandOnPath;
  const runVersion = deps.runVersionCommand ?? defaultRunVersionCommand;
  const warnings: string[] = [];

  let resolvedCommand: string | undefined;
  let matchedCommandName: string | undefined;
  let commandSource: ProviderCommandSource = "missing";

  // 1. Explicit configured path wins over known install paths and PATH
  const explicitRaw = spec.explicitEnvKey ? env[spec.explicitEnvKey]?.trim() : undefined;
  if (explicitRaw && explicitRaw.toLowerCase() !== "auto") {
    const expanded = expandUserPath(explicitRaw, env);
    if (await fileExists(expanded)) {
      resolvedCommand = expanded;
      matchedCommandName = path.basename(expanded);
      commandSource = "explicit";
    } else {
      warnings.push(
        `Configured ${spec.explicitEnvKey} path was not found; falling back to default discovery.`,
      );
    }
  }

  // 2. Known official install locations (shallow, allowlisted only)
  if (!resolvedCommand && spec.knownInstallPaths) {
    const knownPaths = spec.knownInstallPaths(env, platform);
    for (const candidate of knownPaths) {
      if (await fileExists(candidate)) {
        resolvedCommand = candidate;
        matchedCommandName = path.basename(candidate);
        commandSource = "known_path";
        break;
      }
    }
  }

  // 3. PATH lookup for allowlisted command names only
  if (!resolvedCommand) {
    for (const commandName of spec.pathCommands) {
      if (await commandOnPath(commandName)) {
        resolvedCommand = commandName;
        matchedCommandName = commandName;
        commandSource = "path";
        break;
      }
    }
  }

  if (!resolvedCommand || commandSource === "missing") {
    return {
      providerId: spec.providerId,
      installed: false,
      commandSource: "missing",
      warnings,
    };
  }

  // Optional bounded --version check (non-mutating, strict timeout)
  let versionDisplay: string | undefined;
  if (spec.versionArgs && spec.versionArgs.length > 0) {
    try {
      const versionResult = await runVersion(
        resolvedCommand,
        [...spec.versionArgs],
        spec.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS,
      );
      versionDisplay = summarizeVersionOutput(versionResult, env);
    } catch {
      // Version check is best-effort during passive discovery
    }
  }

  return {
    providerId: spec.providerId,
    installed: true,
    commandSource,
    commandDisplay: safeCommandDisplay(resolvedCommand, commandSource),
    versionDisplay,
    warnings,
    resolvedCommand,
    matchedCommandName,
  };
}
