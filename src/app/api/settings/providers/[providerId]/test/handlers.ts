import { NextResponse } from "next/server";
import { readJsonObject } from "@/lib/api/request";
import { jsonError } from "@/lib/api/responses";
import { withLocalDeviceGuard } from "@/lib/local-access";
import {
  runRegisteredProviderTest,
  sanitizeProviderText,
  type ProviderSelection,
} from "@/lib/providers";

interface ProviderTestRouteContext {
  params: Promise<{ providerId: string }>;
}

interface ProviderTestRouteDependencies {
  runRegisteredProviderTest?: typeof runRegisteredProviderTest;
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
  if (typeof source.model === "string" && source.model.trim()) {
    selection.model = source.model.trim();
  }
  if (typeof source.endpoint === "string" && source.endpoint.trim()) {
    selection.endpoint = source.endpoint.trim();
  }
  return Object.keys(selection).length > 0 ? selection : undefined;
}

export function createProviderTestRouteHandlers(
  dependencies: ProviderTestRouteDependencies = {},
) {
  const runTest =
    dependencies.runRegisteredProviderTest ?? runRegisteredProviderTest;

  return {
    POST: withLocalDeviceGuard(
      async (request: Request, context: ProviderTestRouteContext) => {
        const { providerId } = await context.params;
        const normalizedId = providerId?.trim();
        if (!normalizedId) {
          return jsonError("Provider id is required.", 400);
        }

        const body = await readJsonObject(request);
        const selection = parseProviderSelection(body);

        try {
          const result = await runTest(normalizedId, selection);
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
              : "Provider smoke test failed.";
          const status = /does not support/i.test(message) ? 400 : 500;
          return jsonError(message, status);
        }
      },
    ),
  };
}
