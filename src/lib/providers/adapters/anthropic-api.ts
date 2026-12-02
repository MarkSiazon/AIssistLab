import { getRuntimeProviderValue } from "@/lib/settings/runtime-config";
import { sanitizeProviderValue } from "@/lib/providers/sanitize";
import type {
  AiRuntimeProvider,
  ProviderCapability,
  ProviderDiscovery,
  ProviderStatus,
} from "@/lib/providers/types";

const ANTHROPIC_API_CAPABILITIES: readonly ProviderCapability[] = [
  "headless_text",
  "streaming",
  "api_key_auth",
];

function isValidApiKey(value: string | undefined): boolean {
  const trimmed = value?.trim();
  return Boolean(trimmed && trimmed !== "your-api-key-here");
}

export interface AnthropicApiAdapterDeps {
  getApiKey?: () => string | undefined;
}

export function createAnthropicApiAdapter(
  deps: AnthropicApiAdapterDeps = {},
): AiRuntimeProvider {
  const getApiKey =
    deps.getApiKey ?? (() => getRuntimeProviderValue("ANTHROPIC_API_KEY"));

  return {
    id: "anthropic_api",
    label: "Anthropic API",
    kind: "api_direct",
    capabilities: ANTHROPIC_API_CAPABILITIES,

    async discover(): Promise<ProviderDiscovery> {
      const configured = isValidApiKey(getApiKey());
      return {
        providerId: "anthropic_api",
        installed: configured,
        commandSource: configured ? "server" : "missing",
        commandDisplay: configured ? "API key present" : undefined,
        warnings: [],
      };
    },

    async getStatus(): Promise<ProviderStatus> {
      const configured = isValidApiKey(getApiKey());
      if (configured) {
        return {
          providerId: "anthropic_api",
          status: "ready",
          authState: "signed_in",
          smokeState: "not_run",
          message: "API key is configured for direct Anthropic API access.",
          capabilities: [...ANTHROPIC_API_CAPABILITIES],
          sanitizedDetails: {
            apiKeyConfigured: true,
          },
        };
      }

      return {
        providerId: "anthropic_api",
        status: "needs_auth",
        authState: "needs_key",
        smokeState: "not_run",
        message: "ANTHROPIC_API_KEY is missing or still uses a placeholder value.",
        suggestedFix: "Add a valid ANTHROPIC_API_KEY in Settings.",
        capabilities: [...ANTHROPIC_API_CAPABILITIES],
        sanitizedDetails: {
          apiKeyConfigured: false,
        },
      };
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}
