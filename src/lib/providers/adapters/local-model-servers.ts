import {
  MAX_STREAM_BUFFER_BYTES,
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

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
export const DEFAULT_LM_STUDIO_BASE_URL = "http://127.0.0.1:1234/v1";

const PASSIVE_PROBE_TIMEOUT_MS = 1_500;
const SMOKE_TIMEOUT_MS = 30_000;
const GENERATE_TIMEOUT_MS = 90_000;

const LOCAL_SERVER_CAPABILITIES: readonly ProviderCapability[] = [
  "headless_text",
  "streaming",
  "json_output",
  "local_only",
  "model_server",
];

interface LocalServerAdapterDeps {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  probeTimeoutMs?: number;
}

interface LocalCatalogProbe {
  reachable: boolean;
  models: string[];
  error?: string;
}

function extractOllamaModelNames(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models)) return [];
  const names: string[] = [];
  for (const entry of models) {
    if (!entry || typeof entry !== "object") continue;
    const candidate =
      typeof (entry as { name?: unknown }).name === "string"
        ? (entry as { name: string }).name
        : typeof (entry as { model?: unknown }).model === "string"
          ? (entry as { model: string }).model
          : "";
    const trimmed = candidate.trim();
    if (trimmed) names.push(trimmed);
  }
  return names;
}

function extractOllamaChatContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const message = (payload as { message?: { content?: unknown } }).message;
  if (message && typeof message.content === "string") {
    return message.content;
  }
  const responseText = (payload as { response?: unknown }).response;
  return typeof responseText === "string" ? responseText : "";
}

async function* streamOllamaChatResponse(
  response: Response,
): AsyncIterable<string> {
  const contentType = response.headers.get("content-type") ?? "";
  if (
    response.body &&
    (contentType.includes("ndjson") ||
      contentType.includes("json-seq") ||
      contentType.includes("text/plain") ||
      contentType.includes("application/json"))
  ) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_STREAM_BUFFER_BYTES) {
          throw new Error("NDJSON stream buffer exceeded maximum size limit.");
        }
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            const text = extractOllamaChatContent(parsed);
            if (text) yield text;
          } catch {
            /* Ignore partial or malformed NDJSON line */
          }
        }
      }

      buffer += decoder.decode();
      const trailing = buffer.trim();
      if (trailing) {
        try {
          const parsed = JSON.parse(trailing) as unknown;
          const text = extractOllamaChatContent(parsed);
          if (text) yield text;
        } catch {
          /* Ignore trailing non-JSON fragment */
        }
      }
    } finally {
      if (!finished) {
        await reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }
    return;
  }

  const payload = (await response.json()) as unknown;
  const text = extractOllamaChatContent(payload);
  if (text) yield text;
}

export function createOllamaAdapter(
  deps: LocalServerAdapterDeps = {},
): AiRuntimeProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const probeTimeoutMs = deps.probeTimeoutMs ?? PASSIVE_PROBE_TIMEOUT_MS;
  let inFlightProbe: Promise<LocalCatalogProbe> | null = null;

  function readSetting(
    key: "OLLAMA_BASE_URL" | "OLLAMA_HOST" | "OLLAMA_MODEL" | "AI_PROVIDER_MODEL",
  ): string | undefined {
    if (deps.env) return deps.env[key];
    return getRuntimeProviderValue(key);
  }

  function readConfig(selection?: ProviderSelection) {
    const rawEndpoint =
      selection?.endpoint ??
      readSetting("OLLAMA_BASE_URL") ??
      readSetting("OLLAMA_HOST");
    const hasEndpoint = isNonPlaceholderSetting(rawEndpoint);
    const effectiveRaw =
      hasEndpoint && rawEndpoint ? rawEndpoint : DEFAULT_OLLAMA_BASE_URL;
    const validation = validateProviderEndpoint(effectiveRaw, "loopback_only");
    const configuredModel =
      selection?.model?.trim() ||
      readSetting("OLLAMA_MODEL")?.trim() ||
      readSetting("AI_PROVIDER_MODEL")?.trim() ||
      "";

    return {
      hasEndpoint,
      validation,
      configuredModel,
    };
  }

  async function probeCatalog(
    baseUrl: string,
    forceRefresh = false,
  ): Promise<LocalCatalogProbe> {
    if (!forceRefresh && inFlightProbe) {
      return inFlightProbe;
    }

    const promise = (async (): Promise<LocalCatalogProbe> => {
      try {
        const response = await fetchWithTimeout(
          fetchImpl,
          `${baseUrl}/api/tags`,
          { method: "GET", headers: { Accept: "application/json" } },
          probeTimeoutMs,
        );
        if (!response.ok) {
          return {
            reachable: false,
            models: [],
            error: `Ollama returned HTTP ${response.status}.`,
          };
        }
        const payload = (await response.json()) as unknown;
        return {
          reachable: true,
          models: extractOllamaModelNames(payload),
        };
      } catch (error) {
        return {
          reachable: false,
          models: [],
          error: error instanceof Error ? error.message : String(error),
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
    return buildProviderConfigFingerprint("ollama", [
      cfg.validation.ok ? cfg.validation.baseUrl : "invalid-endpoint",
      cfg.configuredModel || "auto-first-model",
    ]);
  }

  return {
    id: "ollama",
    label: "Ollama",
    kind: "local_model_server",
    capabilities: LOCAL_SERVER_CAPABILITIES,

    async discover(options?: ProviderDiscoveryOptions): Promise<ProviderDiscovery> {
      const cfg = readConfig();
      if (!cfg.validation.ok) {
        return {
          providerId: "ollama",
          installed: false,
          commandSource: "missing",
          warnings: [cfg.validation.reason],
        };
      }

      const probe = await probeCatalog(
        cfg.validation.baseUrl,
        options?.forceRefresh,
      );
      if (!probe.reachable) {
        return {
          providerId: "ollama",
          installed: false,
          commandSource: "missing",
          warnings: [],
        };
      }

      const warnings: string[] = [];
      if (probe.models.length === 0 && !cfg.configuredModel) {
        warnings.push(
          "Ollama server is reachable, but no local models were reported by /api/tags.",
        );
      }

      return {
        providerId: "ollama",
        installed: true,
        commandSource: "server",
        commandDisplay: "<local server>",
        versionDisplay:
          probe.models.length === 1
            ? "1 local model"
            : `${probe.models.length} local models`,
        warnings,
      };
    },

    async getStatus(options?: ProviderDiscoveryOptions): Promise<ProviderStatus> {
      const cfg = readConfig();
      const smokeState = resolveProviderSmokeState("ollama", buildFingerprint());

      if (!cfg.validation.ok) {
        return {
          providerId: "ollama",
          status: "blocked",
          authState: "not_checked",
          smokeState,
          message: cfg.validation.reason,
          suggestedFix:
            "Use a loopback Ollama URL such as http://127.0.0.1:11434 in Settings.",
          capabilities: [...LOCAL_SERVER_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: cfg.hasEndpoint,
            loopbackOnly: true,
            serverReachable: false,
            modelCount: 0,
            modelConfigured: Boolean(cfg.configuredModel),
          },
        };
      }

      const probe = await probeCatalog(
        cfg.validation.baseUrl,
        options?.forceRefresh,
      );

      if (!probe.reachable) {
        return {
          providerId: "ollama",
          status: "missing",
          authState: "not_checked",
          smokeState,
          message: "Ollama local model server is not reachable on loopback.",
          suggestedFix:
            "Start Ollama locally (default http://127.0.0.1:11434), then click Detect.",
          capabilities: [...LOCAL_SERVER_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: cfg.hasEndpoint,
            loopbackOnly: true,
            serverReachable: false,
            modelCount: 0,
            modelConfigured: Boolean(cfg.configuredModel),
          },
        };
      }

      const hasModel = probe.models.length > 0 || Boolean(cfg.configuredModel);
      return {
        providerId: "ollama",
        status:
          smokeState === "failed"
            ? "failed"
            : hasModel
              ? "ready"
              : "installed",
        authState: smokeState === "passed" ? "signed_in" : "not_checked",
        smokeState,
        message: hasModel
          ? `Ollama local server is reachable (${probe.models.length} model${probe.models.length === 1 ? "" : "s"} available).`
          : "Ollama local server is reachable, but no local model is installed yet.",
        suggestedFix: hasModel
          ? undefined
          : "Pull a local model (for example: ollama pull llama3.2) or set OLLAMA_MODEL.",
        capabilities: [...LOCAL_SERVER_CAPABILITIES],
        sanitizedDetails: {
          endpointConfigured: cfg.hasEndpoint,
          loopbackOnly: true,
          serverReachable: true,
          modelCount: probe.models.length,
          modelConfigured: Boolean(cfg.configuredModel),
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
            providerId: "ollama",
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
        const probe = await probeCatalog(cfg.validation.baseUrl, true);
        if (!probe.reachable) {
          return rememberProviderSmokeTest(
            {
              providerId: "ollama",
              ok: false,
              status: "failed",
              errorCategory: "unknown",
              message:
                "Ollama local model server is not reachable. Start Ollama locally, then retry Test.",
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
            providerId: "ollama",
            ok: false,
            status: "failed",
            errorCategory: "unknown",
            message:
              "No Ollama model is installed or configured. Pull a model or set OLLAMA_MODEL.",
            testedAt,
            configFingerprint: fingerprint,
          },
          deps.env,
        );
      }

      try {
        const response = await fetchWithTimeout(
          fetchImpl,
          `${cfg.validation.baseUrl}/api/chat`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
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
              providerId: "ollama",
              ok: false,
              status: classified.status,
              errorCategory: classified.category,
              message: sanitizeProviderText(
                errorBody
                  ? `Ollama returned HTTP ${response.status}: ${errorBody.slice(0, 160)}`
                  : `Ollama returned HTTP ${response.status}.`,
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
          extractOllamaChatContent(payload),
          deps.env,
        ).trim();
        const ok = safeText === "OK";

        return rememberProviderSmokeTest(
          {
            providerId: "ollama",
            ok,
            status: ok ? "passed" : "failed",
            errorCategory: ok ? undefined : "unknown",
            message: ok
              ? "Ollama smoke test passed."
              : "Ollama responded, but did not return the expected OK text.",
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
            providerId: "ollama",
            ok: false,
            status: classified.status,
            errorCategory: classified.category,
            message: isAbort
              ? "Ollama smoke test timed out."
              : sanitizeProviderText(rawMessage, deps.env) ||
                "Ollama smoke test failed.",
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
        const probe = await probeCatalog(cfg.validation.baseUrl, true);
        model = probe.models[0] ?? "";
      }
      if (!model) {
        throw new Error(
          "No Ollama model is installed or configured. Pull a model or set OLLAMA_MODEL.",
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
        `${cfg.validation.baseUrl}/api/chat`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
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
              ? `Ollama error (HTTP ${response.status}): ${errorText.slice(0, 200)}`
              : `Ollama error (HTTP ${response.status}).`,
            deps.env,
          ),
        );
      }

      for await (const text of streamOllamaChatResponse(response)) {
        yield { type: "text", text };
      }
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}

export function createLmStudioAdapter(
  deps: LocalServerAdapterDeps = {},
): AiRuntimeProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const probeTimeoutMs = deps.probeTimeoutMs ?? PASSIVE_PROBE_TIMEOUT_MS;
  let inFlightProbe: Promise<LocalCatalogProbe> | null = null;

  function readSetting(
    key:
      | "LM_STUDIO_BASE_URL"
      | "LM_STUDIO_API_BASE"
      | "LM_STUDIO_MODEL"
      | "AI_PROVIDER_MODEL",
  ): string | undefined {
    if (deps.env) return deps.env[key];
    return getRuntimeProviderValue(key);
  }

  function readConfig(selection?: ProviderSelection) {
    const rawEndpoint =
      selection?.endpoint ??
      readSetting("LM_STUDIO_BASE_URL") ??
      readSetting("LM_STUDIO_API_BASE");
    const hasEndpoint = isNonPlaceholderSetting(rawEndpoint);
    const effectiveRaw =
      hasEndpoint && rawEndpoint ? rawEndpoint : DEFAULT_LM_STUDIO_BASE_URL;
    const validation = validateProviderEndpoint(effectiveRaw, "loopback_only");
    const configuredModel =
      selection?.model?.trim() ||
      readSetting("LM_STUDIO_MODEL")?.trim() ||
      readSetting("AI_PROVIDER_MODEL")?.trim() ||
      "";

    return {
      hasEndpoint,
      validation,
      configuredModel,
    };
  }

  async function probeModels(
    baseUrl: string,
    forceRefresh = false,
  ): Promise<LocalCatalogProbe> {
    if (!forceRefresh && inFlightProbe) {
      return inFlightProbe;
    }

    const promise = (async (): Promise<LocalCatalogProbe> => {
      try {
        const response = await fetchWithTimeout(
          fetchImpl,
          `${baseUrl}/models`,
          { method: "GET", headers: { Accept: "application/json" } },
          probeTimeoutMs,
        );
        if (!response.ok) {
          return {
            reachable: false,
            models: [],
            error: `LM Studio returned HTTP ${response.status}.`,
          };
        }
        const payload = (await response.json()) as unknown;
        return {
          reachable: true,
          models: extractOpenAiModelIds(payload),
        };
      } catch (error) {
        return {
          reachable: false,
          models: [],
          error: error instanceof Error ? error.message : String(error),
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
    return buildProviderConfigFingerprint("lm_studio", [
      cfg.validation.ok ? cfg.validation.baseUrl : "invalid-endpoint",
      cfg.configuredModel || "auto-first-model",
    ]);
  }

  return {
    id: "lm_studio",
    label: "LM Studio",
    kind: "local_model_server",
    capabilities: LOCAL_SERVER_CAPABILITIES,

    async discover(options?: ProviderDiscoveryOptions): Promise<ProviderDiscovery> {
      const cfg = readConfig();
      if (!cfg.validation.ok) {
        return {
          providerId: "lm_studio",
          installed: false,
          commandSource: "missing",
          warnings: [cfg.validation.reason],
        };
      }

      const probe = await probeModels(
        cfg.validation.baseUrl,
        options?.forceRefresh,
      );
      if (!probe.reachable) {
        return {
          providerId: "lm_studio",
          installed: false,
          commandSource: "missing",
          warnings: [],
        };
      }

      const warnings: string[] = [];
      if (probe.models.length === 0 && !cfg.configuredModel) {
        warnings.push(
          "LM Studio server is reachable, but no loaded models were reported by /models.",
        );
      }

      return {
        providerId: "lm_studio",
        installed: true,
        commandSource: "server",
        commandDisplay: "<local server>",
        versionDisplay:
          probe.models.length === 1
            ? "1 loaded model"
            : `${probe.models.length} loaded models`,
        warnings,
      };
    },

    async getStatus(options?: ProviderDiscoveryOptions): Promise<ProviderStatus> {
      const cfg = readConfig();
      const smokeState = resolveProviderSmokeState("lm_studio", buildFingerprint());

      if (!cfg.validation.ok) {
        return {
          providerId: "lm_studio",
          status: "blocked",
          authState: "not_checked",
          smokeState,
          message: cfg.validation.reason,
          suggestedFix:
            "Use a loopback LM Studio URL such as http://127.0.0.1:1234/v1 in Settings.",
          capabilities: [...LOCAL_SERVER_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: cfg.hasEndpoint,
            loopbackOnly: true,
            serverReachable: false,
            modelCount: 0,
            modelConfigured: Boolean(cfg.configuredModel),
          },
        };
      }

      const probe = await probeModels(
        cfg.validation.baseUrl,
        options?.forceRefresh,
      );

      if (!probe.reachable) {
        return {
          providerId: "lm_studio",
          status: "missing",
          authState: "not_checked",
          smokeState,
          message: "LM Studio local server is not reachable on loopback.",
          suggestedFix:
            "Start the LM Studio local server (default http://127.0.0.1:1234/v1), then click Detect.",
          capabilities: [...LOCAL_SERVER_CAPABILITIES],
          sanitizedDetails: {
            endpointConfigured: cfg.hasEndpoint,
            loopbackOnly: true,
            serverReachable: false,
            modelCount: 0,
            modelConfigured: Boolean(cfg.configuredModel),
          },
        };
      }

      const hasModel = probe.models.length > 0 || Boolean(cfg.configuredModel);
      return {
        providerId: "lm_studio",
        status:
          smokeState === "failed"
            ? "failed"
            : hasModel
              ? "ready"
              : "installed",
        authState: smokeState === "passed" ? "signed_in" : "not_checked",
        smokeState,
        message: hasModel
          ? `LM Studio local server is reachable (${probe.models.length} model${probe.models.length === 1 ? "" : "s"} available).`
          : "LM Studio local server is reachable, but no model is loaded yet.",
        suggestedFix: hasModel
          ? undefined
          : "Load a model in LM Studio or set LM_STUDIO_MODEL in Settings.",
        capabilities: [...LOCAL_SERVER_CAPABILITIES],
        sanitizedDetails: {
          endpointConfigured: cfg.hasEndpoint,
          loopbackOnly: true,
          serverReachable: true,
          modelCount: probe.models.length,
          modelConfigured: Boolean(cfg.configuredModel),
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
            providerId: "lm_studio",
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
        const probe = await probeModels(cfg.validation.baseUrl, true);
        if (!probe.reachable) {
          return rememberProviderSmokeTest(
            {
              providerId: "lm_studio",
              ok: false,
              status: "failed",
              errorCategory: "unknown",
              message:
                "LM Studio local server is not reachable. Start LM Studio locally, then retry Test.",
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
            providerId: "lm_studio",
            ok: false,
            status: "failed",
            errorCategory: "unknown",
            message:
              "No LM Studio model is loaded or configured. Load a model in LM Studio or set LM_STUDIO_MODEL.",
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
            headers: { "Content-Type": "application/json" },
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
              providerId: "lm_studio",
              ok: false,
              status: classified.status,
              errorCategory: classified.category,
              message: sanitizeProviderText(
                errorBody
                  ? `LM Studio returned HTTP ${response.status}: ${errorBody.slice(0, 160)}`
                  : `LM Studio returned HTTP ${response.status}.`,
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
            providerId: "lm_studio",
            ok,
            status: ok ? "passed" : "failed",
            errorCategory: ok ? undefined : "unknown",
            message: ok
              ? "LM Studio smoke test passed."
              : "LM Studio responded, but did not return the expected OK text.",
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
            providerId: "lm_studio",
            ok: false,
            status: classified.status,
            errorCategory: classified.category,
            message: isAbort
              ? "LM Studio smoke test timed out."
              : sanitizeProviderText(rawMessage, deps.env) ||
                "LM Studio smoke test failed.",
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
        const probe = await probeModels(cfg.validation.baseUrl, true);
        model = probe.models[0] ?? "";
      }
      if (!model) {
        throw new Error(
          "No LM Studio model is loaded or configured. Load a model in LM Studio or set LM_STUDIO_MODEL.",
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
          headers: { "Content-Type": "application/json" },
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
              ? `LM Studio error (HTTP ${response.status}): ${errorText.slice(0, 200)}`
              : `LM Studio error (HTTP ${response.status}).`,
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
