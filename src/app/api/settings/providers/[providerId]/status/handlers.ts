import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api/responses";
import { withLocalDeviceGuard } from "@/lib/local-access";
import {
  getRegisteredProviderStatus,
  sanitizeProviderText,
} from "@/lib/providers";

interface ProviderStatusRouteContext {
  params: Promise<{ providerId: string }>;
}

interface ProviderStatusRouteDependencies {
  getRegisteredProviderStatus?: typeof getRegisteredProviderStatus;
}

function shouldForceRefresh(request: Request): boolean {
  try {
    const { searchParams } = new URL(request.url);
    const refresh = searchParams.get("refresh") ?? searchParams.get("forceRefresh");
    return refresh === "1" || refresh === "true";
  } catch {
    return false;
  }
}

export function createProviderStatusRouteHandlers(
  dependencies: ProviderStatusRouteDependencies = {},
) {
  const loadStatus =
    dependencies.getRegisteredProviderStatus ?? getRegisteredProviderStatus;

  return {
    GET: withLocalDeviceGuard(
      async (request: Request, context: ProviderStatusRouteContext) => {
        const { providerId } = await context.params;
        const normalizedId = providerId?.trim();
        if (!normalizedId) {
          return jsonError("Provider id is required.", 400);
        }

        try {
          const summary = await loadStatus(normalizedId, {
            forceRefresh: shouldForceRefresh(request),
          });
          if (!summary) {
            return jsonError(
              `Unknown provider: ${sanitizeProviderText(normalizedId)}`,
              404,
            );
          }
          return NextResponse.json(summary);
        } catch (err) {
          const message =
            err instanceof Error
              ? sanitizeProviderText(err.message)
              : "Unable to read provider status.";
          return jsonError(message, 500);
        }
      },
    ),
  };
}
