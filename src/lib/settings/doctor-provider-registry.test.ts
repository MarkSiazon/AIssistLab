import assert from "node:assert/strict";
import { buildSetupDoctorReport } from "@/lib/settings/doctor";
import type { PublicProviderRegistryResponse } from "@/lib/providers";
import type { ClaudeCliStatus } from "@/lib/rag/claude-cli-status";

const baseClaude: ClaudeCliStatus = {
  provider: "anthropic_api",
  enabled: false,
  cliPath: "claude",
  configuredCliPath: "auto",
  cliPathSource: "path",
  loginCommand: "claude auth login",
  loginCommandSource: "path",
  loginHelperAvailable: true,
  canOpenLogin: true,
  configDirConfigured: false,
  installed: true,
  version: "1.5.0",
  profiles: [],
  selectedProfile: {
    id: "default",
    label: "Default profile",
    source: "default",
    displayPath: "~/.claude",
    selected: true,
    exists: true,
    auth: { checked: true, loggedIn: true, method: "Claude subscription", error: null },
  },
  selectedProfileFingerprint: "fp1234",
  lastCliSmokeTest: null,
  auth: { checked: true, loggedIn: true, method: "Claude subscription", error: null },
};

const baseInput = {
  env: {
    WORKSPACE_ROOT: "C:\\workspace",
    SKILLS_DIR: "skills",
    LLM_PROVIDER: "anthropic_api",
    ANTHROPIC_API_KEY: "sk-ant-valid-test-key",
    ENABLE_LOCAL_CLAUDE_CLI: "false",
  },
  paths: {
    workspaceRoot: { exists: true, isDirectory: true },
    skillsDir: { exists: true, isDirectory: true },
  },
  index: {
    status: "ready" as const,
    builtAt: "2026-12-01T00:00:00.000Z",
    skillCount: 3,
    chunkCount: 12,
    staleReason: null,
    error: null,
  },
  claude: baseClaude,
};

const readyRegistry: PublicProviderRegistryResponse = {
  activeProviderId: "anthropic_api",
  activeProviderSource: "llm_provider",
  checkedAt: "2026-12-01T00:00:00.000Z",
  installedCount: 3,
  missingCount: 5,
  fallbackOrder: [],
  observability: [],
  providers: [
    {
      id: "anthropic_api",
      label: "Anthropic API",
      kind: "api_direct",
      active: true,
      installed: true,
      status: "ready",
      authState: "signed_in",
      smokeState: "not_run",
      supportsTest: true,
      supportsLogin: false,
      canActivate: true,
      commandSource: "server",
      commandSourceLabel: "API key present",
      message: "API key configured.",
      warnings: [],
      capabilities: ["headless_text", "api_key_auth"],
      routingTags: [],
      checkedAt: "2026-12-01T00:00:00.000Z",
    },
  ],
};

const okReport = buildSetupDoctorReport({
  ...baseInput,
  providerRegistry: readyRegistry,
});
const registryCheck = okReport.checks.find(
  (c) => c.id === "provider-registry-readiness",
);
assert.ok(registryCheck, "Setup Doctor should include provider-registry-readiness check");
assert.equal(registryCheck.status, "ok");
assert.match(registryCheck.message, /Anthropic API/);
assert.match(registryCheck.message, /3 of 1 registered providers|3 of/);

const missingActiveRegistry: PublicProviderRegistryResponse = {
  ...readyRegistry,
  activeProviderId: "unknown_provider",
};
const errorReport = buildSetupDoctorReport({
  ...baseInput,
  providerRegistry: missingActiveRegistry,
});
const errorCheck = errorReport.checks.find(
  (c) => c.id === "provider-registry-readiness",
);
assert.ok(errorCheck);
assert.equal(errorCheck.status, "error");

// V2.3: Active provider mismatch & smoke-test state checks
const pandevActiveRegistry: PublicProviderRegistryResponse = {
  activeProviderId: "pandev_gateway",
  activeProviderSource: "ai_provider",
  checkedAt: "2026-12-01T00:00:00.000Z",
  installedCount: 1,
  missingCount: 0,
  fallbackOrder: [],
  observability: [],
  providers: [
    {
      id: "pandev_gateway",
      label: "PanDev Gateway",
      kind: "api_gateway",
      active: true,
      installed: true,
      status: "ready",
      authState: "signed_in",
      smokeState: "passed",
      supportsTest: true,
      supportsLogin: false,
      canActivate: true,
      commandSource: "server",
      commandSourceLabel: "Endpoint configured",
      message: "PanDev gateway ready.",
      warnings: [],
      capabilities: ["headless_text", "streaming"],
      routingTags: [],
      checkedAt: "2026-12-01T00:00:00.000Z",
    },
  ],
};

const pandevReport = buildSetupDoctorReport({
  ...baseInput,
  env: {
    ...baseInput.env,
    ANTHROPIC_API_KEY: "",
    AI_PROVIDER: "gemini_cli",
  },
  providerRegistry: pandevActiveRegistry,
});
assert.equal(
  pandevReport.checks.some((c) => c.id === "anthropic-api-key"),
  false,
  "Should not emit anthropic-api-key error when active provider is pandev_gateway",
);
const mismatchCheck = pandevReport.checks.find(
  (c) => c.id === "provider-active-mismatch",
);
assert.ok(mismatchCheck, "Should report active provider mismatch");
assert.equal(mismatchCheck.status, "warn");

const smokePassedCheck = pandevReport.checks.find(
  (c) => c.id === "provider-smoke-state",
);
assert.ok(smokePassedCheck, "Should report passed smoke test");
assert.equal(smokePassedCheck.status, "ok");

const staleSmokeReport = buildSetupDoctorReport({
  ...baseInput,
  providerRegistry: {
    ...pandevActiveRegistry,
    providers: [
      { ...pandevActiveRegistry.providers[0], smokeState: "stale" },
    ],
  },
});
const staleCheck = staleSmokeReport.checks.find(
  (c) => c.id === "provider-smoke-state",
);
assert.ok(staleCheck);
assert.equal(staleCheck.status, "warn");

console.log("Setup Doctor provider registry tests passed");
