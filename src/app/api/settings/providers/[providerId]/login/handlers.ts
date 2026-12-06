import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/api/request";
import { jsonError } from "@/lib/api/responses";
import { withLocalDeviceGuard } from "@/lib/local-access";
import {
  launchRegisteredProviderLogin,
  sanitizeProviderText,
  type ProviderSelection,
} from "@/lib/providers";

interface ProviderLoginRouteContext {
  params: Promise<{ providerId: string }>;
}

interface ProviderLoginRouteDependencies {
  launchRegisteredProviderLogin?: typeof launchRegisteredProviderLogin;
}

function parseProviderSelection(
  body: Record<string, unknown> | null,
): ProviderSelection | undefined {
  if (!body) return undefined;
  const source =
    body.selection && typeof body.selection === "object" && !Array.isArray(body.selection)
      ? (body.selection as Record<string, unknown>)
      : body.profileSelection &&
          typeof body.profileSelection === "object" &&
          !Array.isArray(body.profileSelection)
        ? (body.profileSelection as Record<string, unknown>)
        : body;

  const selection: ProviderSelection = {};
  if (typeof source.profileId === "string" && source.profileId.trim()) {
    selection.profileId = source.profileId.trim();
  }
  if (typeof source.manualConfigDir === "string" && source.manualConfigDir.trim()) {
    selection.manualConfigDir = source.manualConfigDir.trim();
  }
  return Object.keys(selection).length > 0 ? selection : undefined;
}

export function createProviderLoginRouteHandlers(
  dependencies: ProviderLoginRouteDependencies = {},
) {
  const launchLogin =
    dependencies.launchRegisteredProviderLogin ?? launchRegisteredProviderLogin;

  return {
    POST: withLocalDeviceGuard(
      async (request: Request, context: ProviderLoginRouteContext) => {
        const { providerId } = await context.params;
        const normalizedId = providerId?.trim();
        if (!normalizedId) {
          return jsonError("Provider id is required.", 400);
        }

        const body = await readJsonObject(request);
        const selection = parseProviderSelection(body);

        try {
          const result = await launchLogin(normalizedId, selection);
          if (!result) {
            return jsonError(
              `Unknown provider: ${sanitizeProviderText(normalizedId)}`,
              404,
            );
          }
          return NextResponse.json(result);
        } catch (err) {
          const message =
            err instanceof Error
              ? sanitizeProviderText(err.message)
              : "Unable to open provider login.";
          const status = /does not support|not installed/i.test(message) ? 400 : 500;
          return jsonError(message, status);
        }
      },
    ),
  };
}
