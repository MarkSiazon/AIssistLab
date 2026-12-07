import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/api/request";
import { jsonError } from "@/lib/api/responses";
import { withLocalDeviceGuard } from "@/lib/local-access";
import {
  getDefaultProviderRegistry,
  getRegisteredProviderStatus,
  sanitizeProviderText,
  validateProviderEndpoint,
} from "@/lib/providers";
import { clearClaudeCliStatusCache } from "@/lib/rag/claude-cli-status";
import {
  parseEnv,
  readEnvFile,
  serializeEnv,
  writeEnvFile,
} from "@/lib/settings/env";
import { applyRuntimeProviderSettings } from "@/lib/settings/runtime-config";

interface ActiveProviderRouteDependencies {
  hasProvider?: (providerId: string) => boolean;
  canActivateProvider?: (providerId: string) => boolean;
  readEnvFile?: typeof readEnvFile;
  writeEnvFile?: typeof writeEnvFile;
  applyRuntimeProviderSettings?: typeof applyRuntimeProviderSettings;
  clearClaudeCliStatusCache?: typeof clearClaudeCliStatusCache;
  getRegisteredProviderStatus?: typeof getRegisteredProviderStatus;
}

export function createActiveProviderRouteHandlers(
  dependencies: ActiveProviderRouteDependencies = {},
) {
  const registry = getDefaultProviderRegistry();
  const hasProvider =
    dependencies.hasProvider ?? ((id: string) => registry.hasProvider(id));
  const canActivateProvider =
    dependencies.canActivateProvider ??
    ((id: string) => typeof registry.getProvider(id)?.generate === "function");
  const loadEnv = dependencies.readEnvFile ?? readEnvFile;
  const saveEnv = dependencies.writeEnvFile ?? writeEnvFile;
  const applyRuntime =
    dependencies.applyRuntimeProviderSettings ?? applyRuntimeProviderSettings;
  const clearClaudeCache =
    dependencies.clearClaudeCliStatusCache ?? clearClaudeCliStatusCache;
  const loadSummary =
    dependencies.getRegisteredProviderStatus ?? getRegisteredProviderStatus;

  return {
    POST: withLocalDeviceGuard(async (request: Request) => {
      const body = await readJsonObject(request);
      const rawProviderId = body?.providerId;
      const providerId =
        typeof rawProviderId === "string" ? rawProviderId.trim() : "";

      if (!providerId) {
        return jsonError("providerId is required.", 400);
      }

      if (!hasProvider(providerId)) {
        return jsonError(
          `Unknown provider: ${sanitizeProviderText(providerId)}`,
          404,
        );
      }

      if (!canActivateProvider(providerId)) {
        return jsonError(
          `Provider "${sanitizeProviderText(providerId)}" is not eligible for active chat routing yet.`,
          400,
        );
      }

      try {
        const existingEnv = await loadEnv();
        const nextVars: Record<string, string> = {
          ...existingEnv.parsed,
          AI_PROVIDER: providerId,
        };

        // Keep legacy LLM_PROVIDER synchronized for full v1 backward compatibility
        if (providerId === "anthropic_api") {
          nextVars.LLM_PROVIDER = "anthropic_api";
        } else if (providerId === "claude_code_cli") {
          nextVars.LLM_PROVIDER = "claude_code_cli";
          nextVars.ENABLE_LOCAL_CLAUDE_CLI = "true";
        }

        if (typeof body?.model === "string") {
          const trimmedModel = body.model.trim();
          if (trimmedModel) {
            nextVars.AI_PROVIDER_MODEL = trimmedModel;
          } else {
            delete nextVars.AI_PROVIDER_MODEL;
          }
        }

        if (typeof body?.endpoint === "string") {
          const trimmedEndpoint = body.endpoint.trim();
          if (trimmedEndpoint) {
            const policy =
              providerId === "ollama" || providerId === "lm_studio"
                ? "loopback_only"
                : providerId === "openrouter"
                  ? "https_only"
                  : "https_or_loopback";
            const validation = validateProviderEndpoint(trimmedEndpoint, policy);
            if (!validation.ok) {
              return jsonError(validation.reason, 400);
            }
            nextVars.AI_PROVIDER_ENDPOINT = validation.baseUrl;
            if (providerId === "pandev_gateway") {
              nextVars.PANDEV_API_BASE = validation.baseUrl;
            } else if (providerId === "ollama") {
              nextVars.OLLAMA_BASE_URL = validation.baseUrl;
            } else if (providerId === "lm_studio") {
              nextVars.LM_STUDIO_BASE_URL = validation.baseUrl;
            } else if (providerId === "litellm") {
              nextVars.LITELLM_BASE_URL = validation.baseUrl;
            } else if (providerId === "openrouter") {
              nextVars.OPENROUTER_BASE_URL = validation.baseUrl;
            }
          }
        }

        const serialized = serializeEnv(nextVars);
        await saveEnv(serialized);
        const parsed = parseEnv(serialized);
        const activeRuntime = applyRuntime(parsed);
        clearClaudeCache();

        const provider = await loadSummary(providerId, { forceRefresh: true });

        return NextResponse.json({
          ok: true,
          activeProviderId: providerId,
          runtimeApplied: true,
          activeRuntime,
          provider,
        });
      } catch (err) {
        const message =
          err instanceof Error
            ? sanitizeProviderText(err.message)
            : "Unable to switch active AI provider.";
        return jsonError(message, 500);
      }
    }),
  };
}
