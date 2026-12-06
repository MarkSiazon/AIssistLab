import assert from "node:assert/strict";
import { createProvidersRouteHandlers } from "@/app/api/settings/providers/handlers";
import { createProviderStatusRouteHandlers } from "@/app/api/settings/providers/[providerId]/status/handlers";
import { createProviderTestRouteHandlers } from "@/app/api/settings/providers/[providerId]/test/handlers";
import { createProviderLoginRouteHandlers } from "@/app/api/settings/providers/[providerId]/login/handlers";
import { createActiveProviderRouteHandlers } from "@/app/api/settings/providers/active/handlers";
import type {
  LoginLaunchResult,
  PublicProviderRegistryResponse,
  PublicProviderSummary,
  SmokeTestResult,
} from "@/lib/providers";
import {
  jsonRequest,
  localRequest,
  nonLocalRequest,
} from "@/lib/test-utils/request";

const mockProvider: PublicProviderSummary = {
  id: "claude_code_cli",
  label: "Claude Code CLI",
  kind: "agent_cli",
  active: true,
  installed: true,
  status: "ready",
  authState: "signed_in",
  smokeState: "passed",
  supportsTest: true,
  supportsLogin: true,
  canActivate: true,
  commandSource: "path",
  commandSourceLabel: "Installed from PATH",
  commandDisplay: "claude",
  versionDisplay: "1.5.0",
  message: "Signed in using Default profile.",
  warnings: [],
  capabilities: ["headless_text", "local_only", "subscription_auth"],
  routingTags: [],
  checkedAt: "2026-12-01T00:00:00.000Z",
};

const mockRegistryResponse: PublicProviderRegistryResponse = {
  activeProviderId: "claude_code_cli",
  activeProviderSource: "llm_provider",
  providers: [mockProvider],
  checkedAt: "2026-12-01T00:00:00.000Z",
  installedCount: 1,
  missingCount: 0,
  fallbackOrder: [],
  observability: [],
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

  // V2.2: POST /api/settings/providers/[providerId]/test
  const mockSmoke: SmokeTestResult = {
    providerId: "pandev_gateway",
    ok: true,
    status: "passed",
    message: "PanDev gateway smoke test passed.",
    outputPreview: "OK",
    testedAt: "2026-12-01T00:00:00.000Z",
    configFingerprint: "fp1234",
  };
  const testRoute = createProviderTestRouteHandlers({
    runRegisteredProviderTest: async (providerId) =>
      providerId === "pandev_gateway" ? mockSmoke : null,
  });

  const forbiddenTest = await testRoute.POST(
    nonLocalRequest("/api/settings/providers/pandev_gateway/test", {
      method: "POST",
    }),
    { params: Promise.resolve({ providerId: "pandev_gateway" }) },
  );
  assert.equal(forbiddenTest.status, 403);

  const okTest = await testRoute.POST(
    jsonRequest("/api/settings/providers/pandev_gateway/test", {}),
    { params: Promise.resolve({ providerId: "pandev_gateway" }) },
  );
  assert.equal(okTest.status, 200);
  const testBody = (await okTest.json()) as SmokeTestResult;
  assert.equal(testBody.ok, true);
  assert.equal(testBody.providerId, "pandev_gateway");

  const notFoundTest = await testRoute.POST(
    jsonRequest("/api/settings/providers/unknown_cli/test", {}),
    { params: Promise.resolve({ providerId: "unknown_cli" }) },
  );
  assert.equal(notFoundTest.status, 404);

  // V2.2: POST /api/settings/providers/[providerId]/login
  const mockLogin: LoginLaunchResult = {
    providerId: "codex_cli",
    launched: true,
    commandDisplay: "codex login",
    message: "Opened Codex CLI login command in a visible terminal.",
  };
  const loginRoute = createProviderLoginRouteHandlers({
    launchRegisteredProviderLogin: async (providerId) => {
      if (providerId === "codex_cli") return mockLogin;
      if (providerId === "anthropic_api") {
        throw new Error('Provider "anthropic_api" does not support interactive CLI login.');
      }
      return null;
    },
  });

  const forbiddenLogin = await loginRoute.POST(
    nonLocalRequest("/api/settings/providers/codex_cli/login", {
      method: "POST",
    }),
    { params: Promise.resolve({ providerId: "codex_cli" }) },
  );
  assert.equal(forbiddenLogin.status, 403);

  const okLogin = await loginRoute.POST(
    jsonRequest("/api/settings/providers/codex_cli/login", {}),
    { params: Promise.resolve({ providerId: "codex_cli" }) },
  );
  assert.equal(okLogin.status, 200);
  const loginBody = (await okLogin.json()) as LoginLaunchResult;
  assert.equal(loginBody.launched, true);
  assert.equal(loginBody.commandDisplay, "codex login");

  const unsupportedLogin = await loginRoute.POST(
    jsonRequest("/api/settings/providers/anthropic_api/login", {}),
    { params: Promise.resolve({ providerId: "anthropic_api" }) },
  );
  assert.equal(unsupportedLogin.status, 400);

  // V2.3: POST /api/settings/providers/active
  let writtenEnv = "";
  let appliedVars: Record<string, string> = {};
  const activeRoute = createActiveProviderRouteHandlers({
    hasProvider: (id) =>
      [
        "anthropic_api",
        "claude_code_cli",
        "ollama",
        "lm_studio",
        "litellm",
        "openrouter",
        "pandev_gateway",
      ].includes(id),
    canActivateProvider: () => true,
    readEnvFile: async () => ({
      raw: "LLM_PROVIDER=anthropic_api\nWORKSPACE_ROOT=C:/work\n",
      parsed: { LLM_PROVIDER: "anthropic_api", WORKSPACE_ROOT: "C:/work" },
      path: ".env.local",
    }),
    writeEnvFile: async (content) => {
      writtenEnv = content;
    },
    applyRuntimeProviderSettings: (vars) => {
      appliedVars = vars;
      return {
        provider:
          vars.LLM_PROVIDER === "claude_code_cli"
            ? "claude_code_cli"
            : "anthropic_api",
        claudeCliEnabled: vars.ENABLE_LOCAL_CLAUDE_CLI === "true",
        configDirConfigured: false,
        source: "runtime",
      };
    },
    clearClaudeCliStatusCache: () => {},
    getRegisteredProviderStatus: async () => mockProvider,
  });

  const forbiddenActive = await activeRoute.POST(
    nonLocalRequest("/api/settings/providers/active", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerId: "pandev_gateway" }),
    }),
  );
  assert.equal(forbiddenActive.status, 403);

  const missingProviderId = await activeRoute.POST(
    jsonRequest("/api/settings/providers/active", {}),
  );
  assert.equal(missingProviderId.status, 400);

  const unknownActive = await activeRoute.POST(
    jsonRequest("/api/settings/providers/active", { providerId: "unknown_cli" }),
  );
  assert.equal(unknownActive.status, 404);

  const okActivePanDev = await activeRoute.POST(
    jsonRequest("/api/settings/providers/active", { providerId: "pandev_gateway" }),
  );
  assert.equal(okActivePanDev.status, 200);
  assert.equal(appliedVars.AI_PROVIDER, "pandev_gateway");
  assert.match(writtenEnv, /AI_PROVIDER=pandev_gateway/);

  const okActiveClaude = await activeRoute.POST(
    jsonRequest("/api/settings/providers/active", { providerId: "claude_code_cli" }),
  );
  assert.equal(okActiveClaude.status, 200);
  assert.equal(appliedVars.AI_PROVIDER, "claude_code_cli");
  assert.equal(appliedVars.LLM_PROVIDER, "claude_code_cli");
  assert.equal(appliedVars.ENABLE_LOCAL_CLAUDE_CLI, "true");

  // V2.4: Active switching + endpoint validation for local servers & gateways
  const okActiveOllama = await activeRoute.POST(
    jsonRequest("/api/settings/providers/active", {
      providerId: "ollama",
      endpoint: "http://127.0.0.1:11434",
      model: "llama3.2",
    }),
  );
  assert.equal(okActiveOllama.status, 200);
  assert.equal(appliedVars.AI_PROVIDER, "ollama");
  assert.equal(appliedVars.OLLAMA_BASE_URL, "http://127.0.0.1:11434");
  assert.equal(appliedVars.AI_PROVIDER_MODEL, "llama3.2");

  const rejectedRemoteOllama = await activeRoute.POST(
    jsonRequest("/api/settings/providers/active", {
      providerId: "ollama",
      endpoint: "https://remote.example",
    }),
  );
  assert.equal(rejectedRemoteOllama.status, 400);

  const rejectedCleartextOpenRouter = await activeRoute.POST(
    jsonRequest("/api/settings/providers/active", {
      providerId: "openrouter",
      endpoint: "http://openrouter.ai/api/v1",
    }),
  );
  assert.equal(rejectedCleartextOpenRouter.status, 400);

  const okActiveOpenRouter = await activeRoute.POST(
    jsonRequest("/api/settings/providers/active", {
      providerId: "openrouter",
      endpoint: "https://openrouter.ai/api/v1",
    }),
  );
  assert.equal(okActiveOpenRouter.status, 200);
  assert.equal(appliedVars.AI_PROVIDER, "openrouter");
  assert.equal(appliedVars.OPENROUTER_BASE_URL, "https://openrouter.ai/api/v1");

  console.log("Settings providers API route tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
