import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api/responses";
import { withLocalDeviceGuard } from "@/lib/local-access";
import {
  discoverAllProviders,
  sanitizeProviderText,
} from "@/lib/providers";

interface ProvidersRouteDependencies {
  discoverAllProviders?: typeof discoverAllProviders;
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

export function createProvidersRouteHandlers(
  dependencies: ProvidersRouteDependencies = {},
) {
  const loadProviders = dependencies.discoverAllProviders ?? discoverAllProviders;

  return {
    GET: withLocalDeviceGuard(async (request: Request) => {
      try {
        const result = await loadProviders({
          forceRefresh: shouldForceRefresh(request),
        });
        return NextResponse.json(result);
      } catch (err) {
        const message =
          err instanceof Error
            ? sanitizeProviderText(err.message)
            : "Unable to discover AI providers.";
        return jsonError(message, 500);
      }
    }),
  };
}
