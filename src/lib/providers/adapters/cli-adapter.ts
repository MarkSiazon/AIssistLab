import { createAsyncTtlCache } from "@/lib/async-ttl-cache";
import {
  discoverCliCommand,
  type CliDiscoveryDeps,
  type CliDiscoverySpec,
} from "@/lib/providers/discovery";
import { sanitizeProviderValue } from "@/lib/providers/sanitize";
import type {
  AiRuntimeProvider,
  ProviderCapability,
  ProviderDiscovery,
  ProviderDiscoveryOptions,
  ProviderStatus,
} from "@/lib/providers/types";

export interface Tier1CliAdapterConfig {
  id: string;
  label: string;
  explicitEnvKey: string;
  pathCommands: readonly string[];
  versionArgs?: readonly string[];
  capabilities: readonly ProviderCapability[];
  installHint: string;
  fallbackCommandWarning?: (matchedCommandName: string) => string | null;
}

const DISCOVERY_CACHE_TTL_MS = 10_000;

export function createTier1CliAdapter(
  config: Tier1CliAdapterConfig,
  deps: CliDiscoveryDeps = {},
): AiRuntimeProvider {
  const spec: CliDiscoverySpec = {
    providerId: config.id,
    explicitEnvKey: config.explicitEnvKey,
    pathCommands: config.pathCommands,
    versionArgs: config.versionArgs ?? ["--version"],
  };

  const cache = createAsyncTtlCache<
    ProviderDiscovery & { matchedCommandName?: string }
  >({
    ttlMs: DISCOVERY_CACHE_TTL_MS,
  });

  async function runDiscovery(options?: ProviderDiscoveryOptions) {
    const cacheKey = `${config.id}:${(deps.env ?? process.env)[config.explicitEnvKey] ?? ""}`;
    return cache.get(
      cacheKey,
      async () => {
        const result = await discoverCliCommand(spec, deps);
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
          matchedCommandName: result.matchedCommandName,
        };
      },
      { forceRefresh: options?.forceRefresh },
    );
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

      if (!discovery.installed) {
        return {
          providerId: config.id,
          status: "missing",
          authState: "not_checked",
          smokeState: "not_run",
          message: `${config.label} was not found on PATH.`,
          suggestedFix: config.installHint,
          capabilities: [...config.capabilities],
          sanitizedDetails: {
            readOnlyDiscovery: true,
          },
        };
      }

      return {
        providerId: config.id,
        status: "installed",
        authState: "not_checked",
        smokeState: "not_run",
        message: `${config.label} is installed locally. Smoke tests and active chat routing arrive in V2.2/V2.3.`,
        suggestedFix:
          discovery.warnings.length > 0 ? discovery.warnings[0] : undefined,
        capabilities: [...config.capabilities],
        sanitizedDetails: {
          readOnlyDiscovery: true,
          commandDetected: discovery.commandDisplay ?? null,
        },
      };
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}

export function createTier1CliAdapters(
  deps: CliDiscoveryDeps = {},
): AiRuntimeProvider[] {
  const configs: Tier1CliAdapterConfig[] = [
    {
      id: "gemini_cli",
      label: "Gemini CLI",
      explicitEnvKey: "GEMINI_CLI_PATH",
      pathCommands: ["gemini"],
      capabilities: ["headless_text", "json_output", "local_only", "subscription_auth"],
      installHint: "Install Gemini CLI or set GEMINI_CLI_PATH in Settings.",
    },
    {
      id: "codex_cli",
      label: "Codex CLI",
      explicitEnvKey: "CODEX_CLI_PATH",
      pathCommands: ["codex"],
      capabilities: ["headless_text", "local_only", "subscription_auth", "api_key_auth"],
      installHint: "Install Codex CLI or set CODEX_CLI_PATH in Settings.",
    },
    {
      id: "kiro_cli",
      label: "Kiro CLI",
      explicitEnvKey: "KIRO_CLI_PATH",
      pathCommands: ["kiro-cli", "kiro"],
      capabilities: ["headless_text", "local_only", "api_key_auth"],
      installHint: "Install Kiro CLI (kiro-cli or kiro) or set KIRO_CLI_PATH in Settings.",
      fallbackCommandWarning: (matched) =>
        matched === "kiro"
          ? "Detected `kiro` instead of `kiro-cli`; headless command shape will be validated before V2.2 smoke tests."
          : null,
    },
    {
      id: "copilot_cli",
      label: "GitHub Copilot CLI",
      explicitEnvKey: "COPILOT_CLI_PATH",
      pathCommands: ["copilot", "gh"],
      capabilities: ["headless_text", "local_only", "subscription_auth"],
      installHint: "Install GitHub Copilot CLI (`copilot` or `gh copilot`) or set COPILOT_CLI_PATH.",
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
    },
  ];

  return configs.map((config) => createTier1CliAdapter(config, deps));
}
