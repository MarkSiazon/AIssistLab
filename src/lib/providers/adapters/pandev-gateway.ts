import { sanitizeProviderValue } from "@/lib/providers/sanitize";
import type {
  AiRuntimeProvider,
  ProviderCapability,
  ProviderDiscovery,
  ProviderStatus,
} from "@/lib/providers/types";

const PANDEV_GATEWAY_CAPABILITIES: readonly ProviderCapability[] = [
  "headless_text",
  "streaming",
  "json_output",
  "api_key_auth",
];

function isNonPlaceholderValue(value: string | undefined): boolean {
  const trimmed = value?.trim();
  return Boolean(
    trimmed &&
      trimmed !== "your-api-key-here" &&
      trimmed !== "changeme",
  );
}

export interface PanDevGatewayAdapterDeps {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export function createPanDevGatewayAdapter(
  deps: PanDevGatewayAdapterDeps = {},
): AiRuntimeProvider {
  const getEnv = () => deps.env ?? process.env;

  function readEnvPresence() {
    const env = getEnv();
    const hasEndpoint = isNonPlaceholderValue(
      env.PANDEV_BASE_URL ?? env.PANDEV_API_BASE_URL,
    );
    const hasApiKey = isNonPlaceholderValue(env.PANDEV_API_KEY);
    return { hasEndpoint, hasApiKey };
  }

  return {
    id: "pandev_gateway",
    label: "PanDev Gateway",
    kind: "api_gateway",
    capabilities: PANDEV_GATEWAY_CAPABILITIES,

    async discover(): Promise<ProviderDiscovery> {
      const { hasEndpoint, hasApiKey } = readEnvPresence();
      const configured = hasEndpoint || hasApiKey;
      const warnings: string[] = [];
      if (hasEndpoint && !hasApiKey) {
        warnings.push("PANDEV_BASE_URL is configured, but PANDEV_API_KEY is missing.");
      } else if (!hasEndpoint && hasApiKey) {
        warnings.push("PANDEV_API_KEY is present, but PANDEV_BASE_URL is not configured.");
      }

      return {
        providerId: "pandev_gateway",
        installed: configured,
        commandSource: configured ? "server" : "missing",
        commandDisplay: configured ? "<configured endpoint>" : undefined,
        warnings,
      };
    },

    async getStatus(): Promise<ProviderStatus> {
      const { hasEndpoint, hasApiKey } = readEnvPresence();

      if (hasEndpoint && hasApiKey) {
        return {
          providerId: "pandev_gateway",
          status: "installed",
          authState: "signed_in",
          smokeState: "not_run",
          message:
            "OpenAI-compatible PanDev gateway endpoint and API key are present. Gateway routing arrives in V2.4.",
          capabilities: [...PANDEV_GATEWAY_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: true,
            apiKeyConfigured: true,
            readOnlyDiscovery: true,
          },
        };
      }

      if (hasEndpoint && !hasApiKey) {
        return {
          providerId: "pandev_gateway",
          status: "needs_auth",
          authState: "needs_key",
          smokeState: "not_run",
          message: "PanDev gateway endpoint is configured, but PANDEV_API_KEY is missing.",
          suggestedFix: "Add PANDEV_API_KEY in Settings when ready to use this gateway.",
          capabilities: [...PANDEV_GATEWAY_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: true,
            apiKeyConfigured: false,
            readOnlyDiscovery: true,
          },
        };
      }

      if (!hasEndpoint && hasApiKey) {
        return {
          providerId: "pandev_gateway",
          status: "needs_auth",
          authState: "unknown",
          smokeState: "not_run",
          message: "PANDEV_API_KEY is set, but PANDEV_BASE_URL is not configured.",
          suggestedFix: "Set PANDEV_BASE_URL in Settings to point to your OpenAI-compatible gateway.",
          capabilities: [...PANDEV_GATEWAY_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: false,
            apiKeyConfigured: true,
            readOnlyDiscovery: true,
          },
        };
      }

      return {
        providerId: "pandev_gateway",
        status: "missing",
        authState: "needs_key",
        smokeState: "not_run",
        message: "PanDev OpenAI-compatible gateway is not configured.",
        suggestedFix:
          "Set PANDEV_BASE_URL and PANDEV_API_KEY in Settings to configure this optional gateway.",
        capabilities: [...PANDEV_GATEWAY_CAPABILITIES],
        sanitizedDetails: {
          endpointConfigured: false,
          apiKeyConfigured: false,
          readOnlyDiscovery: true,
        },
      };
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}
