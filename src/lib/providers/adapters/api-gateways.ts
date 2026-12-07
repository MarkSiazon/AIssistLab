import {
  extractOpenAiChatContent,
  extractOpenAiModelIds,
  fetchWithTimeout,
  isNonPlaceholderSetting,
  streamOpenAiChatResponse,
  validateProviderEndpoint,
} from "@/lib/providers/http-endpoint";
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
  ProviderDiscoveryOptions,
  ProviderSelection,
  ProviderStatus,
  SmokeTestResult,
} from "@/lib/providers/types";
import { getRuntimeProviderValue } from "@/lib/settings/runtime-config";

export const DEFAULT_LITELLM_BASE_URL = "http://127.0.0.1:4000/v1";
export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_OPENROUTER_MODEL = "openrouter/auto";

const PASSIVE_PROBE_TIMEOUT_MS = 1_500;
const SMOKE_TIMEOUT_MS = 30_000;
const GENERATE_TIMEOUT_MS = 90_000;

const LITELLM_CAPABILITIES: readonly ProviderCapability[] = [
  "headless_text",
  "streaming",
  "json_output",
  "api_key_auth",
  "model_server",
];

const OPENROUTER_CAPABILITIES: readonly ProviderCapability[] = [
  "headless_text",
  "streaming",
  "json_output",
  "api_key_auth",
];

interface GatewayAdapterDeps {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  probeTimeoutMs?: number;
}

interface GatewayProbeResult {
  reachable: boolean;
  models: string[];
  healthSource: "models" | "liveliness" | "none";
  httpStatus?: number;
}

function buildBearerHeaders(
  apiKey?: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(extra ?? {}),
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

export function createLiteLlmAdapter(
  deps: GatewayAdapterDeps = {},
): AiRuntimeProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const probeTimeoutMs = deps.probeTimeoutMs ?? PASSIVE_PROBE_TIMEOUT_MS;
  let inFlightProbe: Promise<GatewayProbeResult> | null = null;

  function readSetting(
    key:
      | "LITELLM_BASE_URL"
      | "LITELLM_API_BASE"
      | "LITELLM_API_KEY"
      | "LITELLM_MODEL"
      | "AI_PROVIDER_MODEL",
  ): string | undefined {
    if (deps.env) return deps.env[key];
    return getRuntimeProviderValue(key);
  }

  function readConfig(selection?: ProviderSelection) {
    const rawEndpoint =
      selection?.endpoint ??
      readSetting("LITELLM_BASE_URL") ??
      readSetting("LITELLM_API_BASE");
    const hasEndpoint = isNonPlaceholderSetting(rawEndpoint);
    const effectiveRaw =
      hasEndpoint && rawEndpoint ? rawEndpoint : DEFAULT_LITELLM_BASE_URL;
    const validation = validateProviderEndpoint(
      effectiveRaw,
      "https_or_loopback",
    );
    const rawApiKey = readSetting("LITELLM_API_KEY");
    const hasApiKey = isNonPlaceholderSetting(rawApiKey);
    const configuredModel =
      selection?.model?.trim() ||
      readSetting("LITELLM_MODEL")?.trim() ||
      readSetting("AI_PROVIDER_MODEL")?.trim() ||
      "";

    return {
      hasEndpoint,
      hasApiKey,
      apiKey: hasApiKey && rawApiKey ? rawApiKey.trim() : undefined,
      validation,
      configuredModel,
    };
  }

  async function probeGateway(
    baseUrl: string,
    origin: string,
    apiKey: string | undefined,
    forceRefresh = false,
  ): Promise<GatewayProbeResult> {
    if (!forceRefresh && inFlightProbe) {
      return inFlightProbe;
    }

    const promise = (async (): Promise<GatewayProbeResult> => {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      try {
        const modelsResponse = await fetchWithTimeout(
          fetchImpl,
          `${baseUrl}/models`,
          { method: "GET", headers },
          probeTimeoutMs,
        );
        if (modelsResponse.ok) {
          const payload = (await modelsResponse.json()) as unknown;
          return {
            reachable: true,
            models: extractOpenAiModelIds(payload),
            healthSource: "models",
            httpStatus: modelsResponse.status,
          };
        }

        const liveResponse = await fetchWithTimeout(
          fetchImpl,
          `${origin}/health/liveliness`,
          { method: "GET", headers },
          probeTimeoutMs,
        );
        if (liveResponse.ok) {
          return {
            reachable: true,
            models: [],
            healthSource: "liveliness",
            httpStatus: liveResponse.status,
          };
        }

        return {
          reachable: false,
          models: [],
          healthSource: "none",
          httpStatus: modelsResponse.status,
        };
      } catch {
        return {
          reachable: false,
          models: [],
          healthSource: "none",
        };
      }
    })();

    inFlightProbe = promise;
    try {
      return await promise;
    } finally {
      if (inFlightProbe === promise) {
        inFlightProbe = null;
      }
    }
  }

  function buildFingerprint(selection?: ProviderSelection): string {
    const cfg = readConfig(selection);
    return buildProviderConfigFingerprint("litellm", [
      cfg.validation.ok ? cfg.validation.baseUrl : "invalid-endpoint",
      cfg.hasApiKey ? `key-present:${cfg.apiKey?.length ?? 0}` : "no-key",
      cfg.configuredModel || "auto-first-model",
    ]);
  }

  return {
    id: "litellm",
    label: "LiteLLM",
    kind: "api_gateway",
    capabilities: LITELLM_CAPABILITIES,

    async discover(options?: ProviderDiscoveryOptions): Promise<ProviderDiscovery> {
      const cfg = readConfig();
      const configured = cfg.hasEndpoint || cfg.hasApiKey;

      if (!cfg.validation.ok) {
        return {
          providerId: "litellm",
          installed: false,
          commandSource: "missing",
          warnings: [cfg.validation.reason],
        };
      }

      if (!configured) {
        return {
          providerId: "litellm",
          installed: false,
          commandSource: "missing",
          warnings: [],
        };
      }

      const probe = await probeGateway(
        cfg.validation.baseUrl,
        cfg.validation.origin,
        cfg.apiKey,
        options?.forceRefresh,
      );

      const warnings: string[] = [];
      if (!probe.reachable) {
        warnings.push(
          "LiteLLM endpoint is configured, but /models and /health/liveliness were not reachable.",
        );
      }

      return {
        providerId: "litellm",
        installed: true,
        commandSource: "server",
        commandDisplay: "<configured endpoint>",
        versionDisplay: probe.reachable
          ? probe.models.length > 0
            ? `${probe.models.length} gateway model${probe.models.length === 1 ? "" : "s"}`
            : "Gateway healthy"
          : undefined,
        warnings,
      };
    },

    async getStatus(options?: ProviderDiscoveryOptions): Promise<ProviderStatus> {
      const cfg = readConfig();
      const configured = cfg.hasEndpoint || cfg.hasApiKey;
      const smokeState = resolveProviderSmokeState("litellm", buildFingerprint());

      if (!cfg.validation.ok) {
        return {
          providerId: "litellm",
          status: "blocked",
          authState: cfg.hasApiKey ? "signed_in" : "not_checked",
          smokeState,
          message: cfg.validation.reason,
          suggestedFix:
            "Set LITELLM_BASE_URL to an https:// endpoint or a loopback URL (e.g. http://127.0.0.1:4000/v1).",
          capabilities: [...LITELLM_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: cfg.hasEndpoint,
            apiKeyConfigured: cfg.hasApiKey,
            gatewayReachable: false,
            modelCount: 0,
          },
        };
      }

      if (!configured) {
        return {
          providerId: "litellm",
          status: smokeState === "passed" ? "ready" : "missing",
          authState: smokeState === "passed" ? "signed_in" : "not_checked",
          smokeState,
          message:
            "LiteLLM proxy gateway is not configured yet (defaults to http://127.0.0.1:4000/v1 when tested).",
          suggestedFix:
            "Set LITELLM_BASE_URL (and optional LITELLM_API_KEY) in Settings, or start a local LiteLLM proxy.",
          capabilities: [...LITELLM_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: false,
            apiKeyConfigured: false,
            gatewayReachable: false,
            modelCount: 0,
          },
        };
      }

      const probe = await probeGateway(
        cfg.validation.baseUrl,
        cfg.validation.origin,
        cfg.apiKey,
        options?.forceRefresh,
      );

      if (probe.httpStatus === 401) {
        return {
          providerId: "litellm",
          status: "needs_auth",
          authState: "needs_key",
          smokeState,
          message: "LiteLLM gateway rejected the request with HTTP 401.",
          suggestedFix: "Set a valid LITELLM_API_KEY in Settings, then run Test.",
          capabilities: [...LITELLM_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: cfg.hasEndpoint,
            apiKeyConfigured: cfg.hasApiKey,
            gatewayReachable: false,
            modelCount: 0,
          },
        };
      }

      return {
        providerId: "litellm",
        status:
          smokeState === "failed"
            ? "failed"
            : probe.reachable
              ? "ready"
              : "installed",
        authState: cfg.hasApiKey
          ? "signed_in"
          : smokeState === "passed"
            ? "signed_in"
            : "not_checked",
        smokeState,
        message: probe.reachable
          ? `LiteLLM proxy gateway is reachable (${probe.models.length} model${probe.models.length === 1 ? "" : "s"} discovered).`
          : "LiteLLM proxy gateway is configured, but health check did not respond yet.",
        suggestedFix: probe.reachable
          ? undefined
          : "Verify the LiteLLM proxy is running and click Test.",
        capabilities: [...LITELLM_CAPABILITIES],
        sanitizedDetails: {
          endpointConfigured: cfg.hasEndpoint,
          apiKeyConfigured: cfg.hasApiKey,
          gatewayReachable: probe.reachable,
          modelCount: probe.models.length,
        },
      };
    },

    async test(selection?: ProviderSelection): Promise<SmokeTestResult> {
      const cfg = readConfig(selection);
      const fingerprint = buildFingerprint(selection);
      const testedAt = new Date().toISOString();

      if (!cfg.validation.ok) {
        return rememberProviderSmokeTest(
          {
            providerId: "litellm",
            ok: false,
            status: "blocked",
            errorCategory: "policy_blocked",
            message: cfg.validation.reason,
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      }

      let model = cfg.configuredModel;
      if (!model) {
        const probe = await probeGateway(
          cfg.validation.baseUrl,
          cfg.validation.origin,
          cfg.apiKey,
          true,
        );
        if (probe.httpStatus === 401) {
          return rememberProviderSmokeTest(
            {
              providerId: "litellm",
              ok: false,
              status: "failed",
              errorCategory: "not_signed_in",
              message:
                "LiteLLM gateway returned HTTP 401. Configure LITELLM_API_KEY and retry Test.",
              testedAt,
              configFingerprint: fingerprint,
            },
            deps.env,
          );
        }
        model = probe.models[0] ?? "";
      }

      if (!model) {
        return rememberProviderSmokeTest(
          {
            providerId: "litellm",
            ok: false,
            status: "failed",
            errorCategory: "unknown",
            message:
              "No LiteLLM model was discovered from /models. Set LITELLM_MODEL or AI_PROVIDER_MODEL in Settings.",
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      }

      try {
        const response = await fetchWithTimeout(
          fetchImpl,
          `${cfg.validation.baseUrl}/chat/completions`,
          {
            method: "POST",
            headers: buildBearerHeaders(cfg.apiKey),
            body: JSON.stringify({
              model,
              messages: [{ role: "user", content: SMOKE_TEST_PROMPT }],
              stream: false,
            }),
          },
          SMOKE_TIMEOUT_MS,
        );

        if (!response.ok) {
          const errorBody = await response.text().catch(() => "");
          const classified = categorizeSmokeFailure({
            httpStatus: response.status,
            rawOutput: errorBody || `HTTP ${response.status}`,
          });
          return rememberProviderSmokeTest(
            {
              providerId: "litellm",
              ok: false,
              status: classified.status,
              errorCategory: classified.category,
              message: sanitizeProviderText(
                errorBody
                  ? `LiteLLM gateway returned HTTP ${response.status}: ${errorBody.slice(0, 160)}`
                  : `LiteLLM gateway returned HTTP ${response.status}.`,
                deps.env,
              ),
              testedAt,
              configFingerprint: fingerprint,
            },
            deps.env,
          );
        }

        const payload = (await response.json()) as unknown;
        const safeText = sanitizeProviderText(
          extractOpenAiChatContent(payload),
          deps.env,
        ).trim();
        const ok = safeText === "OK";

        return rememberProviderSmokeTest(
          {
            providerId: "litellm",
            ok,
            status: ok ? "passed" : "failed",
            errorCategory: ok ? undefined : "unknown",
            message: ok
              ? "LiteLLM gateway smoke test passed."
              : "LiteLLM gateway responded, but did not return the expected OK text.",
            outputPreview: safeText || undefined,
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      } catch (error) {
        const isAbort =
          error instanceof Error &&
          (error.name === "AbortError" || /aborted|timeout/i.test(error.message));
        const rawMessage = error instanceof Error ? error.message : String(error);
        const classified = categorizeSmokeFailure({
          timedOut: isAbort,
          rawOutput: rawMessage,
        });
        return rememberProviderSmokeTest(
          {
            providerId: "litellm",
            ok: false,
            status: classified.status,
            errorCategory: classified.category,
            message: isAbort
              ? "LiteLLM gateway smoke test timed out."
              : sanitizeProviderText(rawMessage, deps.env) ||
                "LiteLLM gateway smoke test failed.",
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      }
    },

    async *generate(input: GenerateInput): AsyncIterable<GenerateEvent> {
      const cfg = readConfig();
      if (!cfg.validation.ok) {
        throw new Error(cfg.validation.reason);
      }

      let model = cfg.configuredModel;
      if (!model) {
        const probe = await probeGateway(
          cfg.validation.baseUrl,
          cfg.validation.origin,
          cfg.apiKey,
          true,
        );
        model = probe.models[0] ?? "";
      }
      if (!model) {
        throw new Error(
          "No LiteLLM model is configured or discovered. Set LITELLM_MODEL or AI_PROVIDER_MODEL in Settings.",
        );
      }

      const messages = input.context
        ? [
            { role: "system", content: input.context },
            { role: "user", content: input.prompt },
          ]
        : [{ role: "user", content: input.prompt }];

      const response = await fetchWithTimeout(
        fetchImpl,
        `${cfg.validation.baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: buildBearerHeaders(cfg.apiKey),
          body: JSON.stringify({
            model,
            messages,
            stream: true,
          }),
        },
        input.timeoutMs || GENERATE_TIMEOUT_MS,
        input.abortSignal,
      );

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        throw new Error(
          sanitizeProviderText(
            errorText
              ? `LiteLLM gateway error (HTTP ${response.status}): ${errorText.slice(0, 200)}`
              : `LiteLLM gateway error (HTTP ${response.status}).`,
            deps.env,
          ),
        );
      }

      for await (const text of streamOpenAiChatResponse(response)) {
        yield { type: "text", text };
      }
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}

export function createOpenRouterAdapter(
  deps: GatewayAdapterDeps = {},
): AiRuntimeProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;

  function readSetting(
    key:
      | "OPENROUTER_API_KEY"
      | "OPENROUTER_BASE_URL"
      | "OPENROUTER_API_BASE"
      | "OPENROUTER_MODEL"
      | "AI_PROVIDER_MODEL",
  ): string | undefined {
    if (deps.env) return deps.env[key];
    return getRuntimeProviderValue(key);
  }

  function readConfig(selection?: ProviderSelection) {
    const rawEndpoint =
      selection?.endpoint ??
      readSetting("OPENROUTER_BASE_URL") ??
      readSetting("OPENROUTER_API_BASE");
    const hasEndpoint = isNonPlaceholderSetting(rawEndpoint);
    const effectiveRaw =
      hasEndpoint && rawEndpoint ? rawEndpoint : DEFAULT_OPENROUTER_BASE_URL;
    const validation = validateProviderEndpoint(effectiveRaw, "https_only");
    const rawApiKey = readSetting("OPENROUTER_API_KEY");
    const hasApiKey = isNonPlaceholderSetting(rawApiKey);
    const model =
      selection?.model?.trim() ||
      readSetting("OPENROUTER_MODEL")?.trim() ||
      readSetting("AI_PROVIDER_MODEL")?.trim() ||
      DEFAULT_OPENROUTER_MODEL;

    return {
      hasEndpoint,
      hasApiKey,
      apiKey: hasApiKey && rawApiKey ? rawApiKey.trim() : undefined,
      validation,
      model,
    };
  }

  function buildFingerprint(selection?: ProviderSelection): string {
    const cfg = readConfig(selection);
    return buildProviderConfigFingerprint("openrouter", [
      cfg.validation.ok ? cfg.validation.baseUrl : "invalid-endpoint",
      cfg.hasApiKey ? `key-present:${cfg.apiKey?.length ?? 0}` : "missing-key",
      cfg.model,
    ]);
  }

  return {
    id: "openrouter",
    label: "OpenRouter",
    kind: "api_gateway",
    capabilities: OPENROUTER_CAPABILITIES,

    async discover(): Promise<ProviderDiscovery> {
      const cfg = readConfig();
      if (!cfg.validation.ok) {
        return {
          providerId: "openrouter",
          installed: false,
          commandSource: "missing",
          warnings: [cfg.validation.reason],
        };
      }

      const warnings: string[] = [];
      if (cfg.hasApiKey) {
        warnings.push(
          "Hosted API gateway: prompts are sent to OpenRouter when you run Test or send a chat message.",
        );
      }

      return {
        providerId: "openrouter",
        installed: cfg.hasApiKey,
        commandSource: cfg.hasApiKey ? "server" : "missing",
        commandDisplay: cfg.hasApiKey ? "API key present" : undefined,
        warnings,
      };
    },

    async getStatus(): Promise<ProviderStatus> {
      const cfg = readConfig();
      const smokeState = resolveProviderSmokeState(
        "openrouter",
        buildFingerprint(),
      );

      if (!cfg.validation.ok) {
        return {
          providerId: "openrouter",
          status: "blocked",
          authState: cfg.hasApiKey ? "signed_in" : "needs_key",
          smokeState,
          message: cfg.validation.reason,
          suggestedFix:
            "Use an https:// OpenRouter endpoint (default https://openrouter.ai/api/v1).",
          capabilities: [...OPENROUTER_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: cfg.hasEndpoint,
            apiKeyConfigured: cfg.hasApiKey,
            hostedGateway: true,
          },
        };
      }

      if (!cfg.hasApiKey) {
        return {
          providerId: "openrouter",
          status: "needs_auth",
          authState: "needs_key",
          smokeState,
          message:
            "OPENROUTER_API_KEY is missing or still uses a placeholder value.",
          suggestedFix: "Add OPENROUTER_API_KEY in Settings, then click Test.",
          capabilities: [...OPENROUTER_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: cfg.hasEndpoint,
            apiKeyConfigured: false,
            hostedGateway: true,
          },
        };
      }

      return {
        providerId: "openrouter",
        status: smokeState === "failed" ? "failed" : "ready",
        authState: "signed_in",
        smokeState,
        message:
          "OpenRouter hosted API gateway key is configured. Run Test to verify model catalog and completion access.",
        capabilities: [...OPENROUTER_CAPABILITIES],
        sanitizedDetails: {
          endpointConfigured: cfg.hasEndpoint,
          apiKeyConfigured: true,
          hostedGateway: true,
        },
      };
    },

    async test(selection?: ProviderSelection): Promise<SmokeTestResult> {
      const cfg = readConfig(selection);
      const fingerprint = buildFingerprint(selection);
      const testedAt = new Date().toISOString();

      if (!cfg.validation.ok) {
        return rememberProviderSmokeTest(
          {
            providerId: "openrouter",
            ok: false,
            status: "blocked",
            errorCategory: "policy_blocked",
            message: cfg.validation.reason,
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      }

      if (!cfg.hasApiKey || !cfg.apiKey) {
        return rememberProviderSmokeTest(
          {
            providerId: "openrouter",
            ok: false,
            status: "failed",
            errorCategory: "not_signed_in",
            message: "OPENROUTER_API_KEY is not configured.",
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      }

      try {
        const headers = buildBearerHeaders(cfg.apiKey, {
          "X-Title": "AIssistLab",
        });

        const catalogResponse = await fetchWithTimeout(
          fetchImpl,
          `${cfg.validation.baseUrl}/models`,
          {
            method: "GET",
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${cfg.apiKey}`,
            },
          },
          SMOKE_TIMEOUT_MS,
        );

        if (!catalogResponse.ok) {
          const errorBody = await catalogResponse.text().catch(() => "");
          const classified = categorizeSmokeFailure({
            httpStatus: catalogResponse.status,
            rawOutput: errorBody || `HTTP ${catalogResponse.status}`,
          });
          return rememberProviderSmokeTest(
            {
              providerId: "openrouter",
              ok: false,
              status: classified.status,
              errorCategory: classified.category,
              message: sanitizeProviderText(
                errorBody
                  ? `OpenRouter /models returned HTTP ${catalogResponse.status}: ${errorBody.slice(0, 160)}`
                  : `OpenRouter /models returned HTTP ${catalogResponse.status}.`,
                deps.env,
              ),
              testedAt,
              configFingerprint: fingerprint,
            },
            deps.env,
          );
        }

        const response = await fetchWithTimeout(
          fetchImpl,
          `${cfg.validation.baseUrl}/chat/completions`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              model: cfg.model,
              messages: [{ role: "user", content: SMOKE_TEST_PROMPT }],
              stream: false,
            }),
          },
          SMOKE_TIMEOUT_MS,
        );

        if (!response.ok) {
          const errorBody = await response.text().catch(() => "");
          const classified = categorizeSmokeFailure({
            httpStatus: response.status,
            rawOutput: errorBody || `HTTP ${response.status}`,
          });
          return rememberProviderSmokeTest(
            {
              providerId: "openrouter",
              ok: false,
              status: classified.status,
              errorCategory: classified.category,
              message: sanitizeProviderText(
                errorBody
                  ? `OpenRouter returned HTTP ${response.status}: ${errorBody.slice(0, 160)}`
                  : `OpenRouter returned HTTP ${response.status}.`,
                deps.env,
              ),
              testedAt,
              configFingerprint: fingerprint,
            },
            deps.env,
          );
        }

        const payload = (await response.json()) as unknown;
        const safeText = sanitizeProviderText(
          extractOpenAiChatContent(payload),
          deps.env,
        ).trim();
        const ok = safeText === "OK";

        return rememberProviderSmokeTest(
          {
            providerId: "openrouter",
            ok,
            status: ok ? "passed" : "failed",
            errorCategory: ok ? undefined : "unknown",
            message: ok
              ? "OpenRouter gateway smoke test passed."
              : "OpenRouter responded, but did not return the expected OK text.",
            outputPreview: safeText || undefined,
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      } catch (error) {
        const isAbort =
          error instanceof Error &&
          (error.name === "AbortError" || /aborted|timeout/i.test(error.message));
        const rawMessage = error instanceof Error ? error.message : String(error);
        const classified = categorizeSmokeFailure({
          timedOut: isAbort,
          rawOutput: rawMessage,
        });
        return rememberProviderSmokeTest(
          {
            providerId: "openrouter",
            ok: false,
            status: classified.status,
            errorCategory: classified.category,
            message: isAbort
              ? "OpenRouter smoke test timed out."
              : sanitizeProviderText(rawMessage, deps.env) ||
                "OpenRouter smoke test failed.",
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      }
    },

    async *generate(input: GenerateInput): AsyncIterable<GenerateEvent> {
      const cfg = readConfig();
      if (!cfg.validation.ok) {
        throw new Error(cfg.validation.reason);
      }
      if (!cfg.hasApiKey || !cfg.apiKey) {
        throw new Error(
          "OPENROUTER_API_KEY is not configured. Add OPENROUTER_API_KEY in Settings.",
        );
      }

      const messages = input.context
        ? [
            { role: "system", content: input.context },
            { role: "user", content: input.prompt },
          ]
        : [{ role: "user", content: input.prompt }];

      const response = await fetchWithTimeout(
        fetchImpl,
        `${cfg.validation.baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: buildBearerHeaders(cfg.apiKey, {
            "X-Title": "AIssistLab",
          }),
          body: JSON.stringify({
            model: cfg.model,
            messages,
            stream: true,
          }),
        },
        input.timeoutMs || GENERATE_TIMEOUT_MS,
        input.abortSignal,
      );

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        throw new Error(
          sanitizeProviderText(
            errorText
              ? `OpenRouter error (HTTP ${response.status}): ${errorText.slice(0, 200)}`
              : `OpenRouter error (HTTP ${response.status}).`,
            deps.env,
          ),
        );
      }

      for await (const text of streamOpenAiChatResponse(response)) {
        yield { type: "text", text };
      }
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}
