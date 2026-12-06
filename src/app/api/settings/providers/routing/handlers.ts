import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/api/request";
import { jsonError } from "@/lib/api/responses";
import { withLocalDeviceGuard } from "@/lib/local-access";
import { getDefaultProviderRegistry, sanitizeProviderText } from "@/lib/providers";
import {
  FALLBACK_ORDER_KEY,
  validateFallbackOrder,
} from "@/lib/providers/routing";
import {
  parseEnv,
  readEnvFile,
  serializeEnv,
  writeEnvFile,
} from "@/lib/settings/env";
import { applyRuntimeProviderSettings } from "@/lib/settings/runtime-config";

interface RoutingRouteDependencies {
  readEnvFile?: typeof readEnvFile;
  writeEnvFile?: typeof writeEnvFile;
  applyRuntimeProviderSettings?: typeof applyRuntimeProviderSettings;
  registry?: ReturnType<typeof getDefaultProviderRegistry>;
}

export function createRoutingRouteHandlers(
  dependencies: RoutingRouteDependencies = {},
) {
  const loadEnv = dependencies.readEnvFile ?? readEnvFile;
  const saveEnv = dependencies.writeEnvFile ?? writeEnvFile;
  const applyRuntime =
    dependencies.applyRuntimeProviderSettings ?? applyRuntimeProviderSettings;

  return {
    POST: withLocalDeviceGuard(async (request: Request) => {
      const body = await readJsonObject(request);
      const requested = body?.fallbackOrder;
      if (!Array.isArray(requested)) {
        return jsonError("fallbackOrder must be an array of provider ids.", 400);
      }

      const registry = dependencies.registry ?? getDefaultProviderRegistry();
      const { providerId: primaryId } = registry.resolveActiveProviderId();
      const validation = validateFallbackOrder(requested, registry, primaryId);
      if (!validation.ok) {
        return jsonError(validation.reason, validation.status);
      }

      try {
        const existingEnv = await loadEnv();
        const nextVars: Record<string, string> = { ...existingEnv.parsed };
        if (validation.order.length > 0) {
          nextVars[FALLBACK_ORDER_KEY] = validation.order.join(",");
        } else {
          delete nextVars[FALLBACK_ORDER_KEY];
        }

        const serialized = serializeEnv(nextVars);
        await saveEnv(serialized);
        applyRuntime(parseEnv(serialized));

        return NextResponse.json({
          ok: true,
          runtimeApplied: true,
          fallbackOrder: validation.order,
        });
      } catch (err) {
        const message =
          err instanceof Error
            ? sanitizeProviderText(err.message)
            : "Unable to save provider fallback order.";
        return jsonError(message, 500);
      }
    }),
  };
}
