import Anthropic from "@anthropic-ai/sdk";
import { getRuntimeProviderValue } from "@/lib/settings/runtime-config";
import {
  sanitizeProviderText,
  sanitizeProviderValue,
} from "@/lib/providers/sanitize";
import {
  SMOKE_TEST_PROMPT,
  buildProviderConfigFingerprint,
  categorizeSmokeFailure,
  rememberProviderSmokeTest,
  resolveProviderSmokeState,
} from "@/lib/providers/smoke-state";
import type {
  AiRuntimeProvider,
  GenerateEvent,
  GenerateInput,
  ProviderCapability,
  ProviderDiscovery,
  ProviderStatus,
  SmokeTestResult,
} from "@/lib/providers/types";

const ANTHROPIC_API_CAPABILITIES: readonly ProviderCapability[] = [
  "headless_text",
  "streaming",
  "api_key_auth",
];

const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-6";

function isValidApiKey(value: string | undefined): boolean {
  const trimmed = value?.trim();
  return Boolean(
    trimmed && trimmed !== "your-api-key-here" && trimmed !== "sk-ant-...",
  );
}

export interface AnthropicApiAdapterDeps {
  getApiKey?: () => string | undefined;
  getModel?: () => string | undefined;
  createClient?: (apiKey: string) => Anthropic;
}

export function createAnthropicApiAdapter(
  deps: AnthropicApiAdapterDeps = {},
): AiRuntimeProvider {
  const getApiKey =
    deps.getApiKey ?? (() => getRuntimeProviderValue("ANTHROPIC_API_KEY"));
  const getModel =
    deps.getModel ??
    (() => getRuntimeProviderValue("AI_PROVIDER_MODEL") || DEFAULT_ANTHROPIC_MODEL);
  const createClient = deps.createClient ?? ((apiKey: string) => new Anthropic({ apiKey }));

  let cachedClient: Anthropic | null = null;
  let cachedKey: string | null = null;

  function resolveClient(): Anthropic {
    const apiKey = getApiKey()?.trim();
    if (!isValidApiKey(apiKey) || !apiKey) {
      throw new Error(
        "ANTHROPIC_API_KEY is not configured. Add a valid API key or switch LLM_PROVIDER to claude_code_cli for local CLI mode.",
      );
    }

    if (!cachedClient || cachedKey !== apiKey) {
      cachedClient = createClient(apiKey);
      cachedKey = apiKey;
    }
    return cachedClient;
  }

  function currentFingerprint(): string {
    const apiKey = getApiKey()?.trim() ?? "";
    const configured = isValidApiKey(apiKey);
    return buildProviderConfigFingerprint("anthropic_api", [
      configured ? "configured" : "missing",
      configured ? `${apiKey.length}` : "0",
      getModel() ?? DEFAULT_ANTHROPIC_MODEL,
    ]);
  }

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
      const smokeState = resolveProviderSmokeState(
        "anthropic_api",
        currentFingerprint(),
      );

      if (configured) {
        return {
          providerId: "anthropic_api",
          status: "ready",
          authState: "signed_in",
          smokeState,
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
        smokeState,
        message: "ANTHROPIC_API_KEY is missing or still uses a placeholder value.",
        suggestedFix: "Add a valid ANTHROPIC_API_KEY in Settings.",
        capabilities: [...ANTHROPIC_API_CAPABILITIES],
        sanitizedDetails: {
          apiKeyConfigured: false,
        },
      };
    },

    async test(): Promise<SmokeTestResult> {
      const fingerprint = currentFingerprint();
      const testedAt = new Date().toISOString();
      const apiKey = getApiKey()?.trim();

      if (!isValidApiKey(apiKey) || !apiKey) {
        return rememberProviderSmokeTest({
          providerId: "anthropic_api",
          ok: false,
          status: "failed",
          errorCategory: "not_signed_in",
          message: "ANTHROPIC_API_KEY is not configured.",
          testedAt,
          configFingerprint: fingerprint,
        });
      }

      try {
        const client = resolveClient();
        const model = getModel() || DEFAULT_ANTHROPIC_MODEL;
        const response = await client.messages.create({
          model,
          max_tokens: 16,
          messages: [{ role: "user", content: SMOKE_TEST_PROMPT }],
        });
        const text = response.content
          .filter((block) => block.type === "text")
          .map((block) => ("text" in block ? block.text : ""))
          .join("")
          .trim();
        const safeText = sanitizeProviderText(text);
        const ok = safeText === "OK";
        return rememberProviderSmokeTest({
          providerId: "anthropic_api",
          ok,
          status: ok ? "passed" : "failed",
          errorCategory: ok ? undefined : "unknown",
          message: ok
            ? "Anthropic API smoke test passed."
            : "Anthropic API responded, but did not return the expected OK text.",
          outputPreview: safeText || undefined,
          testedAt,
          configFingerprint: fingerprint,
        });
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const status =
          typeof (error as { status?: unknown })?.status === "number"
            ? ((error as { status: number }).status)
            : undefined;
        const classified = categorizeSmokeFailure({
          httpStatus: status,
          rawOutput: raw,
        });
        return rememberProviderSmokeTest({
          providerId: "anthropic_api",
          ok: false,
          status: classified.status,
          errorCategory: classified.category,
          message: sanitizeProviderText(raw) || "Anthropic API smoke test failed.",
          testedAt,
          configFingerprint: fingerprint,
        });
      }
    },

    async *generate(input: GenerateInput): AsyncIterable<GenerateEvent> {
      const client = resolveClient();
      const model = getModel() || DEFAULT_ANTHROPIC_MODEL;
      const stream = client.messages.stream({
        model,
        max_tokens: 1024,
        system: input.context,
        messages: [{ role: "user", content: input.prompt }],
      });

      for await (const event of stream) {
        if (
          event.type === "content_block_delta" &&
          event.delta.type === "text_delta"
        ) {
          yield { type: "text", text: event.delta.text };
        }
      }
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}
