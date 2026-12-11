import assert from "node:assert/strict";
import {
  createAnthropicApiAdapter,
  createClaudeCliAdapter,
  createPanDevGatewayAdapter,
  createProviderRegistry,
  createTier1CliAdapters,
  discoverCliCommand,
  getDefaultProviderRegistry,
} from "@/lib/providers";
import type { ClaudeCliStatus } from "@/lib/rag/claude-cli-status";

async function main() {
  // 1. Default registry includes all expected Tier 1 + Anthropic API + PanDev Gateway adapters
  const defaultRegistry = getDefaultProviderRegistry();
  const ids = defaultRegistry.listProviders().map((p) => p.id);
  for (const expectedId of [
    "anthropic_api",
    "claude_code_cli",
    "gemini_cli",
    "codex_cli",
    "kiro_cli",
    "copilot_cli",
    "qwen_cli",
    "opencode_cli",
    "aider_cli",
    "cursor_agent_cli",
    "continue_cli",
    "goose_cli",
    "cline_cli",
    "ollama",
    "lm_studio",
    "litellm",
    "openrouter",
    "pandev_gateway",
  ]) {
    assert.equal(
      ids.includes(expectedId),
      true,
      `Default registry should include ${expectedId}`,
    );
  }

  // 2. Duplicate provider IDs are rejected
  assert.throws(
    () =>
      createProviderRegistry([
        createAnthropicApiAdapter(),
        createAnthropicApiAdapter(),
      ]),
    /Duplicate provider adapter id/,
  );

  // 3. Unknown provider IDs are refused (returns null)
  assert.equal(defaultRegistry.hasProvider("unknown_cli"), false);
  assert.equal(defaultRegistry.getProvider("unknown_cli"), null);
  assert.equal(
    await defaultRegistry.getProviderSummary("unknown_cli"),
    null,
  );

  // 4. Active provider resolution: AI_PROVIDER > LLM_PROVIDER > default
  assert.deepEqual(
    defaultRegistry.resolveActiveProviderId({
      AI_PROVIDER: "gemini_cli",
      LLM_PROVIDER: "claude_code_cli",
    }),
    { providerId: "gemini_cli", source: "ai_provider" },
  );
  assert.deepEqual(
    defaultRegistry.resolveActiveProviderId({
      LLM_PROVIDER: "claude_code_cli",
    }),
    { providerId: "claude_code_cli", source: "llm_provider" },
  );
  assert.deepEqual(
    defaultRegistry.resolveActiveProviderId({
      LLM_PROVIDER: "anthropic_api",
    }),
    { providerId: "anthropic_api", source: "llm_provider" },
  );
  assert.deepEqual(
    defaultRegistry.resolveActiveProviderId({
      AI_PROVIDER: "not_registered",
      LLM_PROVIDER: "claude_code_cli",
    }),
    { providerId: "claude_code_cli", source: "llm_provider" },
    "Unregistered AI_PROVIDER should fall back cleanly",
  );
  assert.deepEqual(
    defaultRegistry.resolveActiveProviderId({}),
    { providerId: "anthropic_api", source: "default" },
  );

  // 5. Discovery precedence: explicit > known_path > PATH > missing
  const explicitWin = await discoverCliCommand(
    {
      providerId: "test_cli",
      explicitEnvKey: "TEST_CLI_PATH",
      knownInstallPaths: () => ["/known/test"],
      pathCommands: ["test"],
      versionArgs: ["--version"],
    },
    {
      env: { TEST_CLI_PATH: "/explicit/test" },
      fileExists: async (p) => p === "/explicit/test" || p === "/known/test",
      commandOnPath: async () => true,
      runVersionCommand: async () => ({
        code: 0,
        stdout: "test 2.0.0\n",
        stderr: "",
        timedOut: false,
      }),
    },
  );
  assert.equal(explicitWin.installed, true);
  assert.equal(explicitWin.commandSource, "explicit");
  assert.equal(explicitWin.versionDisplay, "test 2.0.0");

  const knownWin = await discoverCliCommand(
    {
      providerId: "test_cli",
      knownInstallPaths: () => ["/known/test"],
      pathCommands: ["test"],
    },
    {
      env: {},
      fileExists: async (p) => p === "/known/test",
      commandOnPath: async () => true,
    },
  );
  assert.equal(knownWin.installed, true);
  assert.equal(knownWin.commandSource, "known_path");

  const pathWin = await discoverCliCommand(
    {
      providerId: "test_cli",
      knownInstallPaths: () => ["/known/test"],
      pathCommands: ["test"],
    },
    {
      env: {},
      fileExists: async () => false,
      commandOnPath: async (cmd) => cmd === "test",
    },
  );
  assert.equal(pathWin.installed, true);
  assert.equal(pathWin.commandSource, "path");

  const missingResult = await discoverCliCommand(
    {
      providerId: "test_cli",
      pathCommands: ["missing-cmd"],
    },
    {
      env: {},
      fileExists: async () => false,
      commandOnPath: async () => false,
    },
  );
  assert.equal(missingResult.installed, false);
  assert.equal(missingResult.commandSource, "missing");

  // 6. Kiro adapter checks both kiro-cli and kiro
  const kiroSeen: string[] = [];
  const tier1Adapters = createTier1CliAdapters({
    env: {},
    fileExists: async () => false,
    commandOnPath: async (cmd) => {
      if (cmd === "kiro-cli" || cmd === "kiro") kiroSeen.push(cmd);
      return cmd === "kiro";
    },
    runVersionCommand: async () => ({
      code: 0,
      stdout: "kiro 0.9.1",
      stderr: "",
      timedOut: false,
    }),
  });
  const kiroAdapter = tier1Adapters.find((a) => a.id === "kiro_cli");
  assert.ok(kiroAdapter, "Kiro adapter should exist");
  const kiroDiscovery = await kiroAdapter.discover({ forceRefresh: true });
  assert.deepEqual(kiroSeen, ["kiro-cli", "kiro"]);
  assert.equal(kiroDiscovery.installed, true);
  assert.equal(kiroDiscovery.commandSource, "path");
  assert.equal(kiroDiscovery.warnings.length > 0, true);

  // 7. PanDev Gateway adapter checks env presence only and never exposes secrets
  const pandevConfigured = createPanDevGatewayAdapter({
    env: {
      PANDEV_BASE_URL: "https://gateway.internal.example/v1",
      PANDEV_API_KEY: "pandev_secret_value_12345",
    },
  });
  const pandevDiscovery = await pandevConfigured.discover();
  const pandevStatus = await pandevConfigured.getStatus();
  assert.equal(pandevDiscovery.installed, true);
  assert.equal(pandevDiscovery.commandSource, "server");
  assert.equal(pandevStatus.authState, "signed_in");
  const pandevJson = JSON.stringify({ pandevDiscovery, pandevStatus });
  assert.equal(pandevJson.includes("pandev_secret_value_12345"), false);
  assert.equal(pandevJson.includes("gateway.internal.example"), false);

  const pandevMissing = createPanDevGatewayAdapter({ env: {} });
  const pandevMissingDiscovery = await pandevMissing.discover();
  assert.equal(pandevMissingDiscovery.installed, false);
  assert.equal(pandevMissingDiscovery.commandSource, "missing");

  // 8. Claude reference adapter wraps existing ClaudeCliStatus cleanly
  const mockClaudeStatus: ClaudeCliStatus = {
    provider: "claude_code_cli",
    enabled: true,
    cliPath: "claude",
    configuredCliPath: "auto",
    cliPathSource: "path",
    loginCommand: "claude auth login",
    loginCommandSource: "path",
    loginHelperAvailable: true,
    canOpenLogin: true,
    configDirConfigured: false,
    installed: true,
    version: "claude 1.5.0",
    profiles: [
      {
        id: "default",
        label: "Default profile",
        source: "default",
        displayPath: "~/.claude",
        selected: true,
        exists: true,
        auth: {
          checked: true,
          loggedIn: true,
          method: "Claude subscription",
          error: null,
        },
      },
    ],
    selectedProfile: {
      id: "default",
      label: "Default profile",
      source: "default",
      displayPath: "~/.claude",
      selected: true,
      exists: true,
      auth: {
        checked: true,
        loggedIn: true,
        method: "Claude subscription",
        error: null,
      },
    },
    selectedProfileFingerprint: "fp1234567890abcd",
    lastCliSmokeTest: {
      checked: true,
      ok: true,
      output: "OK",
      error: null,
      provider: "claude_code_cli",
      profileId: "default",
      configFingerprint: "fp1234567890abcd",
    },
    auth: {
      checked: true,
      loggedIn: true,
      method: "Claude subscription",
      error: null,
    },
  };

  const claudeAdapter = createClaudeCliAdapter({
    getStatus: async () => mockClaudeStatus,
  });
  const testRegistry = createProviderRegistry([
    createAnthropicApiAdapter({ getApiKey: () => "sk-ant-valid-test" }),
    claudeAdapter,
  ]);
  const summary = await testRegistry.discoverAll({
    env: { LLM_PROVIDER: "claude_code_cli" },
  });
  assert.equal(summary.activeProviderId, "claude_code_cli");
  assert.equal(summary.installedCount, 2);
  const claudeCard = summary.providers.find((p) => p.id === "claude_code_cli");
  assert.ok(claudeCard);
  assert.equal(claudeCard.active, true);
  assert.equal(claudeCard.status, "ready");
  assert.equal(claudeCard.authState, "signed_in");
  assert.equal(claudeCard.smokeState, "passed");

  console.log("Provider registry and discovery tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
