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
  ProviderSelection,
  ProviderStatus,
  SmokeTestResult,
} from "@/lib/providers/types";
import { getRuntimeProviderValue } from "@/lib/settings/runtime-config";

export const DEFAULT_PANDEV_API_BASE = "https://llmrouter.boyemma.com/v1";
const DEFAULT_PANDEV_MODEL = "auto";
const DEFAULT_PANDEV_TIMEOUT_MS = 30_000;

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

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function extractChatCompletionContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0] as {
    message?: { content?: unknown };
    delta?: { content?: unknown };
  };
  // Explicitly read message.content / delta.content and ignore reasoning_content
  const content = first?.message?.content ?? first?.delta?.content;
  return typeof content === "string" ? content : "";
}

export interface PanDevGatewayAdapterDeps {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

export function createPanDevGatewayAdapter(
  deps: PanDevGatewayAdapterDeps = {},
): AiRuntimeProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;

  function readSetting(
    key:
      | "PANDEV_API_BASE"
      | "PANDEV_BASE_URL"
      | "PANDEV_API_BASE_URL"
      | "PANDEV_API_KEY"
      | "AI_PROVIDER_MODEL",
  ): string | undefined {
    if (deps.env) return deps.env[key];
    return getRuntimeProviderValue(key);
  }

  function readGatewayConfig(selection?: ProviderSelection) {
    const rawEndpoint =
      selection?.endpoint ??
      readSetting("PANDEV_API_BASE") ??
      readSetting("PANDEV_BASE_URL") ??
      readSetting("PANDEV_API_BASE_URL");
    const hasEndpoint = isNonPlaceholderValue(rawEndpoint);
    const rawApiKey = readSetting("PANDEV_API_KEY");
    const hasApiKey = isNonPlaceholderValue(rawApiKey);
    const effectiveBaseUrl = normalizeBaseUrl(
      hasEndpoint && rawEndpoint ? rawEndpoint : DEFAULT_PANDEV_API_BASE,
    );
    const model =
      selection?.model?.trim() ||
      readSetting("AI_PROVIDER_MODEL")?.trim() ||
      DEFAULT_PANDEV_MODEL;

    return {
      hasEndpoint,
      hasApiKey,
      apiKey: hasApiKey && rawApiKey ? rawApiKey.trim() : undefined,
      effectiveBaseUrl,
      model,
    };
  }

  function buildFingerprint(selection?: ProviderSelection): string {
    const cfg = readGatewayConfig(selection);
    return buildProviderConfigFingerprint("pandev_gateway", [
      cfg.effectiveBaseUrl,
      cfg.hasApiKey ? "key-present" : "free-mode",
      cfg.model,
    ]);
  }

  function buildHeaders(apiKey?: string): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  async function fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      return await fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  return {
    id: "pandev_gateway",
    label: "PanDev Gateway",
    kind: "api_gateway",
    capabilities: PANDEV_GATEWAY_CAPABILITIES,

    async discover(): Promise<ProviderDiscovery> {
      const { hasEndpoint, hasApiKey } = readGatewayConfig();
      const configured = hasEndpoint || hasApiKey;
      const warnings: string[] = [];
      if (hasEndpoint && !hasApiKey) {
        warnings.push(
          "PANDEV_API_KEY is not set; using PanDev gateway without an API key (free router mode).",
        );
      } else if (!hasEndpoint && hasApiKey) {
        warnings.push(
          "PANDEV_API_KEY is present; using default PanDev gateway endpoint.",
        );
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
      const { hasEndpoint, hasApiKey } = readGatewayConfig();
      const smokeState = resolveProviderSmokeState(
        "pandev_gateway",
        buildFingerprint(),
      );

      if (hasEndpoint && hasApiKey) {
        return {
          providerId: "pandev_gateway",
          status: smokeState === "failed" ? "failed" : "ready",
          authState: "signed_in",
          smokeState,
          message:
            "OpenAI-compatible PanDev gateway endpoint and API key are configured.",
          capabilities: [...PANDEV_GATEWAY_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: true,
            apiKeyConfigured: true,
          },
        };
      }

      if (hasEndpoint && !hasApiKey) {
        return {
          providerId: "pandev_gateway",
          status: smokeState === "passed" ? "ready" : "installed",
          authState: "not_checked",
          smokeState,
          message:
            "PanDev gateway endpoint is configured (free router mode without API key). Run Test to verify.",
          suggestedFix:
            "Click Test to verify the PanDev gateway or add PANDEV_API_KEY if required.",
          capabilities: [...PANDEV_GATEWAY_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: true,
            apiKeyConfigured: false,
          },
        };
      }

      if (!hasEndpoint && hasApiKey) {
        return {
          providerId: "pandev_gateway",
          status: smokeState === "failed" ? "failed" : "ready",
          authState: "signed_in",
          smokeState,
          message:
            "PANDEV_API_KEY is set and will use the default PanDev gateway endpoint.",
          capabilities: [...PANDEV_GATEWAY_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: false,
            apiKeyConfigured: true,
          },
        };
      }

      return {
        providerId: "pandev_gateway",
        status: smokeState === "passed" ? "ready" : "missing",
        authState: smokeState === "passed" ? "signed_in" : "not_checked",
        smokeState,
        message:
          smokeState === "passed"
            ? "PanDev gateway passed the latest smoke test using the default free router endpoint."
            : "PanDev OpenAI-compatible gateway uses the default free router when tested or activated.",
        suggestedFix:
          "Click Test to verify the default PanDev gateway, or set PANDEV_API_BASE / PANDEV_API_KEY in Settings.",
        capabilities: [...PANDEV_GATEWAY_CAPABILITIES],
        sanitizedDetails: {
          endpointConfigured: false,
          apiKeyConfigured: false,
        },
      };
    },

    async test(selection?: ProviderSelection): Promise<SmokeTestResult> {
      const cfg = readGatewayConfig(selection);
      const fingerprint = buildFingerprint(selection);
      const testedAt = new Date().toISOString();
      const url = `${cfg.effectiveBaseUrl}/chat/completions`;

      try {
        const response = await fetchWithTimeout(
          url,
          {
            method: "POST",
            headers: buildHeaders(cfg.apiKey),
            body: JSON.stringify({
              model: cfg.model,
              messages: [{ role: "user", content: SMOKE_TEST_PROMPT }],
              chat_template_kwargs: { enable_thinking: false },
              stream: false,
            }),
          },
          DEFAULT_PANDEV_TIMEOUT_MS,
        );

        if (!response.ok) {
          const errorBody = await response.text().catch(() => "");
          const classified = categorizeSmokeFailure({
            httpStatus: response.status,
            rawOutput: errorBody || `HTTP ${response.status}`,
          });
          return rememberProviderSmokeTest(
            {
              providerId: "pandev_gateway",
              ok: false,
              status: classified.status,
              errorCategory: classified.category,
              message:
                sanitizeProviderText(
                  errorBody
                    ? `PanDev gateway returned HTTP ${response.status}: ${errorBody.slice(0, 160)}`
                    : `PanDev gateway returned HTTP ${response.status}.`,
                  deps.env,
                ),
              testedAt,
              configFingerprint: fingerprint,
            },
            deps.env,
          );
        }

        const payload = (await response.json()) as unknown;
        const rawContent = extractChatCompletionContent(payload);
        const safeContent = sanitizeProviderText(rawContent, deps.env).trim();
        const ok = safeContent === "OK";

        return rememberProviderSmokeTest(
          {
            providerId: "pandev_gateway",
            ok,
            status: ok ? "passed" : "failed",
            errorCategory: ok ? undefined : "unknown",
            message: ok
              ? "PanDev gateway smoke test passed."
              : "PanDev gateway responded, but did not return the expected OK text.",
            outputPreview: safeContent || undefined,
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      } catch (error) {
        const isAbort =
          error instanceof Error &&
          (error.name === "AbortError" || /aborted|timeout/i.test(error.message));
        const rawMessage =
          error instanceof Error ? error.message : String(error);
        const classified = categorizeSmokeFailure({
          timedOut: isAbort,
          rawOutput: rawMessage,
        });
        return rememberProviderSmokeTest(
          {
            providerId: "pandev_gateway",
            ok: false,
            status: classified.status,
            errorCategory: classified.category,
            message: isAbort
              ? "PanDev gateway smoke test timed out."
              : sanitizeProviderText(rawMessage, deps.env) ||
                "PanDev gateway smoke test failed.",
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      }
    },

    async *generate(input: GenerateInput): AsyncIterable<GenerateEvent> {
      const cfg = readGatewayConfig();
      const url = `${cfg.effectiveBaseUrl}/chat/completions`;
      const messages = input.context
        ? [
            { role: "system", content: input.context },
            { role: "user", content: input.prompt },
          ]
        : [{ role: "user", content: input.prompt }];

      const response = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: buildHeaders(cfg.apiKey),
          body: JSON.stringify({
            model: cfg.model,
            messages,
            chat_template_kwargs: { enable_thinking: false },
            stream: true,
          }),
        },
        input.timeoutMs || 60_000,
        input.abortSignal,
      );

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        throw new Error(
          sanitizeProviderText(
            errorText
              ? `PanDev gateway error (HTTP ${response.status}): ${errorText.slice(0, 200)}`
              : `PanDev gateway error (HTTP ${response.status}).`,
            deps.env,
          ),
        );
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream") && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith("data:")) continue;
              const data = trimmed.slice(5).trim();
              if (!data || data === "[DONE]") continue;
              try {
                const chunk = JSON.parse(data) as unknown;
                const text = extractChatCompletionContent(chunk);
                if (text) {
                  yield { type: "text", text };
                }
              } catch {
                /* Ignore malformed SSE keepalive frames */
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
        return;
      }

      const payload = (await response.json()) as unknown;
      const text = extractChatCompletionContent(payload);
      if (text) {
        yield { type: "text", text };
      }
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}
