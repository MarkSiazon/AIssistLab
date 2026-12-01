import assert from "node:assert/strict";
import { createProvidersRouteHandlers } from "@/app/api/settings/providers/handlers";
import { createProviderStatusRouteHandlers } from "@/app/api/settings/providers/[providerId]/status/handlers";
import type {
  PublicProviderRegistryResponse,
  PublicProviderSummary,
} from "@/lib/providers";
import { localRequest, nonLocalRequest } from "@/lib/test-utils/request";

const mockProvider: PublicProviderSummary = {
  id: "claude_code_cli",
  label: "Claude Code CLI",
  kind: "agent_cli",
  active: true,
  installed: true,
  status: "ready",
  authState: "signed_in",
  smokeState: "passed",
  commandSource: "path",
  commandSourceLabel: "Installed from PATH",
  commandDisplay: "claude",
  versionDisplay: "1.5.0",
  message: "Signed in using Default profile.",
  warnings: [],
  capabilities: ["headless_text", "local_only", "subscription_auth"],
  checkedAt: "2026-12-01T00:00:00.000Z",
};

const mockRegistryResponse: PublicProviderRegistryResponse = {
  activeProviderId: "claude_code_cli",
  activeProviderSource: "llm_provider",
  providers: [mockProvider],
  checkedAt: "2026-12-01T00:00:00.000Z",
  installedCount: 1,
  missingCount: 0,
};

async function main() {
  let lastForceRefresh: boolean | undefined;
  const providersRoute = createProvidersRouteHandlers({
    discoverAllProviders: async (opts) => {
      lastForceRefresh = opts?.forceRefresh;
      return mockRegistryResponse;
    },
  });

  // Non-local rejected with 403
  const forbiddenList = await providersRoute.GET(
    nonLocalRequest("/api/settings/providers"),
  );
  assert.equal(forbiddenList.status, 403);

  // Localhost allowed
  const okList = await providersRoute.GET(
    localRequest("/api/settings/providers"),
  );
  assert.equal(okList.status, 200);
  assert.equal(lastForceRefresh, false);
  const listBody = (await okList.json()) as PublicProviderRegistryResponse;
  assert.equal(listBody.activeProviderId, "claude_code_cli");
  assert.equal(listBody.providers.length, 1);

  // Explicit refresh=1 propagates forceRefresh: true
  const refreshList = await providersRoute.GET(
    localRequest("/api/settings/providers?refresh=1"),
  );
  assert.equal(refreshList.status, 200);
  assert.equal(lastForceRefresh, true);

  // Single provider status route
  let lastProviderId: string | undefined;
  const statusRoute = createProviderStatusRouteHandlers({
    getRegisteredProviderStatus: async (providerId, opts) => {
      lastProviderId = providerId;
      lastForceRefresh = opts?.forceRefresh;
      return providerId === "claude_code_cli" ? mockProvider : null;
    },
  });

  const forbiddenStatus = await statusRoute.GET(
    nonLocalRequest("/api/settings/providers/claude_code_cli/status"),
    { params: Promise.resolve({ providerId: "claude_code_cli" }) },
  );
  assert.equal(forbiddenStatus.status, 403);

  const okStatus = await statusRoute.GET(
    localRequest("/api/settings/providers/claude_code_cli/status?refresh=1"),
    { params: Promise.resolve({ providerId: "claude_code_cli" }) },
  );
  assert.equal(okStatus.status, 200);
  assert.equal(lastProviderId, "claude_code_cli");
  assert.equal(lastForceRefresh, true);

  const notFoundStatus = await statusRoute.GET(
    localRequest("/api/settings/providers/unknown_cli/status"),
    { params: Promise.resolve({ providerId: "unknown_cli" }) },
  );
  assert.equal(notFoundStatus.status, 404);

  console.log("Settings providers API route tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
