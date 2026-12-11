import assert from "node:assert/strict";
import {
  buildSanitizedCliEnv,
  clearProviderSmokeStates,
  createProviderRegistry,
  createTier3CliAdapters,
} from "@/lib/providers";
import {
  MAX_CLI_NDJSON_BYTES,
  assertSafeClineArgs,
  assertSafeContinueArgs,
  assertSafeCursorAgentArgs,
  assertSafeGooseArgs,
  extractCursorAgentJsonError,
  extractCursorAgentJsonText,
} from "@/lib/providers/adapters/cli-adapter";
import {
  clearProviderEvents,
  listProviderEvents,
} from "@/lib/providers/observability";
import { getProviderRoutingTags } from "@/lib/providers/routing";
import { sanitizeProviderText } from "@/lib/providers/sanitize";
import { generateStream } from "@/lib/rag/generator";
import type { ClaudeCliStatus } from "@/lib/rag/claude-cli-status";
import { buildSetupDoctorReport } from "@/lib/settings/doctor";
import {
  groupProvidersByCategory,
  providerCapabilityLabel,
  providerStatusLabel,
  providerStatusTone,
} from "@/lib/ui/settings-providers-panel";

function mockClaudeBase(): ClaudeCliStatus {
  return {
    provider: "anthropic_api",
    enabled: false,
    cliPath: "claude",
    configuredCliPath: "auto",
    cliPathSource: "path",
    loginCommand: "claude auth login",
    loginCommandSource: "path",
    loginHelperAvailable: false,
    canOpenLogin: false,
    configDirConfigured: false,
    installed: false,
    version: null,
    profiles: [],
    selectedProfile: {
      id: "default",
      label: "Default profile",
      source: "default",
      displayPath: "~/.claude",
      selected: true,
      exists: false,
      auth: { checked: false, loggedIn: null, method: null, error: null },
    },
    selectedProfileFingerprint: "fp-default",
    lastCliSmokeTest: null,
    auth: { checked: false, loggedIn: null, method: null, error: null },
  };
}

async function main() {
  clearProviderSmokeStates();
  clearProviderEvents();

  // 1. Missing binary cleanly reports missing status and deterministic suggestedFix
  const [missingCursor] = createTier3CliAdapters({
    env: { NODE_ENV: "development", PATH: "/usr/bin" },
    platform: "linux",
    fileExists: async () => false,
    commandOnPath: async () => false,
  });
  assert.ok(missingCursor);
  assert.equal(missingCursor.id, "cursor_agent_cli");

  const missingReg = createProviderRegistry([missingCursor]);
  const missingSummary = await missingReg.discoverAll({
    env: { AI_PROVIDER: "cursor_agent_cli" },
  });
  assert.equal(missingSummary.installedCount, 0);
  assert.equal(missingSummary.missingCount, 1);

  const missingCard = missingSummary.providers.find(
    (p) => p.id === "cursor_agent_cli",
  );
  assert.ok(missingCard);
  assert.equal(missingCard.installed, false);
  assert.equal(missingCard.status, "missing");
  assert.equal(missingCard.commandSource, "missing");
  assert.match(missingCard.suggestedFix ?? "", /CURSOR_AGENT_CLI_PATH/);
  assert.deepEqual(missingCard.capabilities, [
    "headless_text",
    "json_output",
    "local_only",
    "subscription_auth",
    "api_key_auth",
  ]);
  assert.equal(missingCard.supportsLogin, true);

  // 2. Discovery precedence: explicit > known_path (win32 & posix) > PATH
  const [winPs1PreferredAdapter] = createTier3CliAdapters({
    env: {
      NODE_ENV: "development",
      LOCALAPPDATA: "C:\\Users\\AliceDev\\AppData\\Local",
    },
    platform: "win32",
    fileExists: async (candidate) =>
      candidate ===
        "C:\\Users\\AliceDev\\AppData\\Local\\cursor-agent\\cursor-agent.ps1" ||
      candidate ===
        "C:\\Users\\AliceDev\\AppData\\Local\\cursor-agent\\cursor-agent.cmd",
    commandOnPath: async () => false,
    runVersionCommand: async () => ({
      code: 0,
      stdout: "2026.12.02-8b70b6c",
      stderr: "",
      timedOut: false,
    }),
  });
  const winPs1PreferredDisc = await winPs1PreferredAdapter.discover({
    forceRefresh: true,
  });
  assert.equal(winPs1PreferredDisc.installed, true);
  assert.equal(winPs1PreferredDisc.commandSource, "known_path");
  assert.equal(winPs1PreferredDisc.commandDisplay, "cursor-agent.ps1");
  assert.equal(winPs1PreferredDisc.versionDisplay, "2026.12.02-8b70b6c");

  const [winKnownAdapter] = createTier3CliAdapters({
    env: {
      NODE_ENV: "development",
      LOCALAPPDATA: "C:\\Users\\AliceDev\\AppData\\Local",
    },
    platform: "win32",
    fileExists: async (candidate) =>
      candidate ===
      "C:\\Users\\AliceDev\\AppData\\Local\\cursor-agent\\cursor-agent.cmd",
    commandOnPath: async () => false,
    runVersionCommand: async () => ({
      code: 0,
      stdout: "2026.12.02-8b70b6c",
      stderr: "",
      timedOut: false,
    }),
  });
  const winKnownDisc = await winKnownAdapter.discover({ forceRefresh: true });
  assert.equal(winKnownDisc.installed, true);
  assert.equal(winKnownDisc.commandSource, "known_path");
  assert.equal(winKnownDisc.commandDisplay, "cursor-agent.cmd");
  assert.equal(winKnownDisc.versionDisplay, "2026.12.02-8b70b6c");

  const [posixKnownAdapter] = createTier3CliAdapters({
    env: {
      NODE_ENV: "development",
      HOME: "/home/alicedev",
    },
    platform: "linux",
    fileExists: async (candidate) =>
      candidate === "/home/alicedev/.local/bin/cursor-agent",
    commandOnPath: async () => false,
    runVersionCommand: async () => ({
      code: 0,
      stdout: "2026.12.02-8b70b6c",
      stderr: "",
      timedOut: false,
    }),
  });
  const posixKnownDisc = await posixKnownAdapter.discover({
    forceRefresh: true,
  });
  assert.equal(posixKnownDisc.installed, true);
  assert.equal(posixKnownDisc.commandSource, "known_path");
  assert.equal(posixKnownDisc.commandDisplay, "cursor-agent");

  const [explicitAdapter] = createTier3CliAdapters({
    env: {
      NODE_ENV: "development",
      CURSOR_AGENT_CLI_PATH: "/custom/bin/cursor-agent",
      HOME: "/home/alicedev",
    },
    platform: "linux",
    fileExists: async (candidate) => candidate === "/custom/bin/cursor-agent",
    commandOnPath: async () => false,
    runVersionCommand: async () => ({
      code: 0,
      stdout: "2026.12.02-8b70b6c",
      stderr: "",
      timedOut: false,
    }),
  });
  const explicitDisc = await explicitAdapter.discover({ forceRefresh: true });
  assert.equal(explicitDisc.installed, true);
  assert.equal(explicitDisc.commandSource, "explicit");
  assert.equal(explicitDisc.commandDisplay, "cursor-agent");

  const [pathAdapter] = createTier3CliAdapters({
    env: { NODE_ENV: "development", PATH: "/usr/local/bin" },
    platform: "linux",
    fileExists: async () => false,
    commandOnPath: async (cmd) => cmd === "cursor-agent",
    runVersionCommand: async () => ({
      code: 0,
      stdout: "2026.12.02-8b70b6c",
      stderr: "",
      timedOut: false,
    }),
  });
  const pathDisc = await pathAdapter.discover({ forceRefresh: true });
  assert.equal(pathDisc.installed, true);
  assert.equal(pathDisc.commandSource, "path");
  assert.equal(pathDisc.commandDisplay, "cursor-agent");

  // 3. No-write read-only arg safety guard
  assert.deepEqual(
    assertSafeCursorAgentArgs([
      "--print",
      "--mode",
      "ask",
      "--output-format",
      "json",
      "Reply exactly: OK",
    ]),
    ["--print", "--mode", "ask", "--output-format", "json", "Reply exactly: OK"],
  );
  assert.deepEqual(
    assertSafeCursorAgentArgs([
      "--print",
      "--mode=plan",
      "--output-format=json",
      "Prompt",
    ]),
    ["--print", "--mode=plan", "--output-format=json", "Prompt"],
  );
  for (const dangerousFlag of [
    "-f",
    "--force",
    "--yolo",
    "--approve-mcps",
    "--trust",
    "--auto-review",
  ]) {
    assert.throws(
      () =>
        assertSafeCursorAgentArgs([
          "--print",
          "--mode",
          "ask",
          "--output-format",
          "json",
          dangerousFlag,
          "Prompt",
        ]),
      /forbids/i,
    );
  }
  assert.throws(
    () =>
      assertSafeCursorAgentArgs([
        "--mode",
        "ask",
        "--output-format",
        "json",
        "Prompt",
      ]),
    /requires --print/i,
  );
  assert.throws(
    () =>
      assertSafeCursorAgentArgs([
        "--print",
        "--output-format",
        "json",
        "Prompt",
      ]),
    /requires --mode ask or --mode plan/i,
  );
  assert.throws(
    () =>
      assertSafeCursorAgentArgs([
        "--print",
        "--mode",
        "agent",
        "--output-format",
        "json",
        "Prompt",
      ]),
    /requires --mode ask or --mode plan/i,
  );
  assert.throws(
    () =>
      assertSafeCursorAgentArgs(["--print", "--mode", "ask", "Prompt"]),
    /requires --output-format json/i,
  );

  // 4. Cursor Agent JSON & NDJSON response + error extraction
  assert.equal(
    extractCursorAgentJsonText(
      '\u001b[32m{"type":"result","subtype":"success","is_error":false,"result":"OK"}\u001b[0m',
    ),
    "OK",
  );
  const ndjsonStream = [
    '{"type":"system","subtype":"init"}',
    '{"type":"thinking","delta":{"text":"internal thought"}}',
    '{"type":"tool_call","subtype":"started"}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"OK"}]}}',
    '{"type":"result","subtype":"success","is_error":false,"result":"OK"}',
  ].join("\n");
  assert.equal(extractCursorAgentJsonText(ndjsonStream), "OK");
  assert.equal(
    extractCursorAgentJsonError(
      '{"type":"result","is_error":true,"error":"Not logged in. Run cursor-agent login."}',
    ),
    "Not logged in. Run cursor-agent login.",
  );
  assert.equal(
    extractCursorAgentJsonError(
      '{"type":"error","message":"Authentication expired"}',
    ),
    "Authentication expired",
  );
  assert.throws(
    () => extractCursorAgentJsonText("x".repeat(MAX_CLI_NDJSON_BYTES + 64)),
    /maximum size limit/i,
  );

  // 5. No-write smoke test, smoke failure classification, openLogin, and generate()
  let recordedArgs: string[] = [];
  let recordedEnv: NodeJS.ProcessEnv | undefined;
  let launchedLogin: { command: string; args: string[] } | null = null;
  const [liveCursor] = createTier3CliAdapters({
    env: {
      NODE_ENV: "development",
      PATH: "/usr/bin",
      CURSOR_API_KEY: "crsr_local_cursor_test_key",
      GROK_BUILD_API_KEY: "grok_conflicting_key",
      OPENAI_API_KEY: "sk-conflicting-openai",
      ANTHROPIC_API_KEY: "sk-ant-conflicting",
    },
    platform: "linux",
    fileExists: async () => false,
    commandOnPath: async (cmd) => cmd === "cursor-agent",
    runVersionCommand: async () => ({
      code: 0,
      stdout: "2026.12.02-8b70b6c",
      stderr: "",
      timedOut: false,
    }),
    runSmokeProcess: async (_command, args, options) => {
      recordedArgs = args;
      recordedEnv = options.env;
      return {
        code: 0,
        stdout: '{"type":"result","subtype":"success","is_error":false,"result":"OK"}',
        stderr: "",
        timedOut: false,
      };
    },
    launchLoginProcess: (command, args) => {
      launchedLogin = { command, args };
    },
  });

  const smokeOk = await liveCursor.test!();
  assert.equal(smokeOk.ok, true);
  assert.equal(smokeOk.status, "passed");
  assert.equal(recordedArgs.includes("--print"), true);
  assert.equal(recordedArgs.includes("--mode"), true);
  assert.equal(recordedArgs[recordedArgs.indexOf("--mode") + 1], "ask");
  assert.equal(recordedArgs.includes("--output-format"), true);
  assert.equal(
    recordedArgs[recordedArgs.indexOf("--output-format") + 1],
    "json",
  );
  assert.equal(recordedArgs.includes("--force"), false);
  assert.equal(recordedArgs.includes("--yolo"), false);
  assert.equal(recordedEnv?.CURSOR_API_KEY, "crsr_local_cursor_test_key");
  assert.equal(recordedEnv?.GROK_BUILD_API_KEY, undefined);
  assert.equal(recordedEnv?.OPENAI_API_KEY, undefined);
  assert.equal(recordedEnv?.ANTHROPIC_API_KEY, undefined);

  const loginRes = await liveCursor.openLogin!();
  assert.equal(loginRes.launched, true);
  assert.deepEqual(launchedLogin, {
    command: "cursor-agent",
    args: ["login"],
  });

  // 6. Failure classification: not_signed_in & permission_required & timeout
  const [notSignedInAdapter] = createTier3CliAdapters({
    env: { NODE_ENV: "development", PATH: "/usr/bin" },
    platform: "linux",
    fileExists: async () => false,
    commandOnPath: async () => true,
    runSmokeProcess: async () => ({
      code: 1,
      stdout: '{"type":"result","is_error":true,"error":"Not logged in"}',
      stderr: "",
      timedOut: false,
    }),
  });
  const notSignedInSmoke = await notSignedInAdapter.test!();
  assert.equal(notSignedInSmoke.ok, false);
  assert.equal(notSignedInSmoke.errorCategory, "not_signed_in");
  const notSignedInStatus = await notSignedInAdapter.getStatus({
    forceRefresh: true,
  });
  assert.match(notSignedInStatus.suggestedFix ?? "", /cursor-agent login/);

  const [permAdapter] = createTier3CliAdapters({
    env: { NODE_ENV: "development", PATH: "/usr/bin" },
    platform: "linux",
    fileExists: async () => false,
    commandOnPath: async () => true,
    runSmokeProcess: async () => ({
      code: 1,
      stdout: "",
      stderr: "Interactive workspace trust required: trust this directory?",
      timedOut: false,
    }),
  });
  const permSmoke = await permAdapter.test!();
  assert.equal(permSmoke.ok, false);
  assert.equal(permSmoke.errorCategory, "permission_required");

  const [timeoutAdapter] = createTier3CliAdapters({
    env: { NODE_ENV: "development", PATH: "/usr/bin" },
    platform: "linux",
    fileExists: async () => false,
    commandOnPath: async () => true,
    runSmokeProcess: async () => ({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    }),
  });
  const timeoutSmoke = await timeoutAdapter.test!();
  assert.equal(timeoutSmoke.ok, false);
  assert.equal(timeoutSmoke.status, "timeout");
  assert.equal(timeoutSmoke.errorCategory, "timeout");

  // generate() maps interactive trust prompt to permission_required and does not fall back
  const genEvents = [];
  for await (const ev of permAdapter.generate!({
    prompt: "Explain repo",
    context: "",
    citations: [],
    timeoutMs: 5_000,
  })) {
    genEvents.push(ev);
  }
  assert.equal(genEvents.length, 1);
  assert.equal(genEvents[0].type, "error");
  if (genEvents[0].type === "error") {
    assert.equal(genEvents[0].code, "permission_required");
  }

  clearProviderEvents();
  const prevAi = process.env.AI_PROVIDER;
  const prevFallback = process.env.AI_PROVIDER_FALLBACK_ORDER;
  try {
    process.env.AI_PROVIDER = "cursor_agent_cli";
    process.env.AI_PROVIDER_FALLBACK_ORDER = "";
    const permRegistry = createProviderRegistry([permAdapter]);
    await assert.rejects(async () => {
      for await (const chunk of generateStream("q", [], {
        registry: permRegistry,
        allowAgentCli: true,
      })) {
        void chunk;
      }
    }, /permission/i);
    const [permEvent] = listProviderEvents();
    assert.equal(permEvent.providerId, "cursor_agent_cli");
    assert.equal(permEvent.status, "error");
    assert.equal(permEvent.errorCategory, "policy");
  } finally {
    if (prevAi === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = prevAi;
    if (prevFallback === undefined) delete process.env.AI_PROVIDER_FALLBACK_ORDER;
    else process.env.AI_PROVIDER_FALLBACK_ORDER = prevFallback;
  }

  // 7. Hosted production gate (production_rejected) blocks Cursor Agent without spawning
  for (const hostedEnv of [
    { VERCEL: "1", NODE_ENV: "development" },
    { NODE_ENV: "production" },
  ]) {
    let spawnedInHosted = false;
    const [hostedCursor] = createTier3CliAdapters({
      env: { ...hostedEnv, PATH: "/usr/bin" },
      platform: "linux",
      fileExists: async () => {
        spawnedInHosted = true;
        return true;
      },
      commandOnPath: async () => {
        spawnedInHosted = true;
        return true;
      },
      runVersionCommand: async () => {
        spawnedInHosted = true;
        return { code: 0, stdout: "2026.12.02-8b70b6c", stderr: "", timedOut: false };
      },
      runSmokeProcess: async () => {
        spawnedInHosted = true;
        return { code: 0, stdout: "OK", stderr: "", timedOut: false };
      },
      launchLoginProcess: () => {
        spawnedInHosted = true;
      },
    });

    const disc = await hostedCursor.discover({ forceRefresh: true });
    assert.equal(disc.installed, false);
    assert.equal(disc.commandSource, "missing");
    assert.match(disc.warnings[0] ?? "", /production_rejected/);

    const status = await hostedCursor.getStatus({ forceRefresh: true });
    assert.equal(status.status, "blocked");
    assert.match(status.message, /production_rejected/);
    assert.match(status.suggestedFix ?? "", /localhost/i);

    const smoke = await hostedCursor.test!();
    assert.equal(smoke.ok, false);
    assert.equal(smoke.status, "blocked");
    assert.equal(smoke.errorCategory, "policy_blocked");
    assert.match(smoke.message, /production_rejected/);

    await assert.rejects(hostedCursor.openLogin!(), /production_rejected/);

    const hostedGenEvents = [];
    for await (const ev of hostedCursor.generate!({
      prompt: "hi",
      context: "",
      citations: [],
      timeoutMs: 5_000,
    })) {
      hostedGenEvents.push(ev);
    }
    assert.equal(hostedGenEvents.length, 1);
    assert.equal(hostedGenEvents[0].type, "error");
    if (hostedGenEvents[0].type === "error") {
      assert.equal(hostedGenEvents[0].code, "production_rejected");
    }

    assert.equal(
      spawnedInHosted,
      false,
      "Hosted production must never probe or spawn cursor-agent binary",
    );

    const hostedRegistry = createProviderRegistry([hostedCursor]);
    const hostedSummary = await hostedRegistry.discoverAll({
      env: { AI_PROVIDER: "cursor_agent_cli" },
    });
    const doctorReport = buildSetupDoctorReport({
      env: {
        WORKSPACE_ROOT: "C:\\w",
        SKILLS_DIR: "skills",
        LLM_PROVIDER: "anthropic_api",
        AI_PROVIDER: "cursor_agent_cli",
        ENABLE_LOCAL_CLAUDE_CLI: "false",
      },
      paths: {
        workspaceRoot: { exists: true, isDirectory: true },
        skillsDir: { exists: true, isDirectory: true },
      },
      index: {
        status: "ready",
        builtAt: "2026-12-01T00:00:00.000Z",
        skillCount: 1,
        chunkCount: 1,
        staleReason: null,
        error: null,
      },
      claude: mockClaudeBase(),
      providerRegistry: hostedSummary,
    });
    const doctorCheck = doctorReport.checks.find(
      (c) => c.id === "provider-registry-readiness",
    );
    assert.ok(doctorCheck);
    assert.equal(doctorCheck.status, "warn");
    assert.match(doctorCheck.suggestedFix ?? "", /localhost/i);
  }

  // 8. Routing tags, UI panel helpers, and zero-leak sanitization coverage
  assert.deepEqual(
    getProviderRoutingTags("cursor_agent_cli", "agent_cli"),
    ["code_edit"],
  );
  assert.equal(providerStatusLabel("blocked"), "Local-only");
  assert.equal(providerStatusTone("blocked"), "warn");
  assert.equal(providerCapabilityLabel("subscription_auth"), "Subscription auth");
  const groups = groupProvidersByCategory([
    { id: "cursor_agent_cli", kind: "agent_cli" as const },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "Local Subscription CLIs");

  const sanitizedEnv = buildSanitizedCliEnv("cursor_agent_cli", {
    CURSOR_API_KEY: "crsr_keep_me_12345",
    GROK_BUILD_API_KEY: "grok_drop_me_12345",
    OPENAI_API_KEY: "sk-drop-me",
    KIRO_API_KEY: "kiro_drop_me",
  });
  assert.equal(sanitizedEnv.CURSOR_API_KEY, "crsr_keep_me_12345");
  assert.equal(sanitizedEnv.GROK_BUILD_API_KEY, undefined);
  assert.equal(sanitizedEnv.OPENAI_API_KEY, undefined);
  assert.equal(sanitizedEnv.KIRO_API_KEY, undefined);

  const leaked = [
    "~/.cursor/auth.json",
    "C:\\Users\\AliceDev\\.cursor\\config.json",
    "C:\\Users\\AliceDev\\AppData\\Local\\cursor-agent\\token.json",
    "CURSOR_API_KEY=crsr_secret_token_999",
    "GROK_BUILD_API_KEY=grok_secret_token_999",
    "Authorization: Bearer topsecretjwt12345",
    "Email: alice@example.com",
  ].join("\n");
  const scrubbed = sanitizeProviderText(leaked, {
    USERPROFILE: "C:\\Users\\AliceDev",
    HOME: "/home/alicedev",
  });
  assert.equal(scrubbed.includes("AliceDev"), false);
  assert.equal(scrubbed.includes("config.json"), false);
  assert.equal(scrubbed.includes("token.json"), false);
  assert.equal(scrubbed.includes("crsr_secret_token_999"), false);
  assert.equal(scrubbed.includes("grok_secret_token_999"), false);
  assert.equal(scrubbed.includes("topsecretjwt12345"), false);
  assert.equal(scrubbed.includes("alice@example.com"), false);

  // 9. Continue, Goose, and Cline Tier-3 adapters
  const tier3MissingAdapters = createTier3CliAdapters({
    env: { NODE_ENV: "development", PATH: "/usr/bin" },
    platform: "linux",
    fileExists: async () => false,
    commandOnPath: async () => false,
  });
  assert.deepEqual(
    tier3MissingAdapters.map((a) => a.id),
    ["cursor_agent_cli", "continue_cli", "goose_cli", "cline_cli"],
  );
  const tier3MissingReg = createProviderRegistry(tier3MissingAdapters);
  const tier3MissingSummary = await tier3MissingReg.discoverAll({
    env: { AI_PROVIDER: "continue_cli" },
  });
  assert.equal(tier3MissingSummary.installedCount, 0);
  assert.equal(tier3MissingSummary.missingCount, 4);

  const missingContinue = tier3MissingSummary.providers.find(
    (p) => p.id === "continue_cli",
  );
  const missingGoose = tier3MissingSummary.providers.find(
    (p) => p.id === "goose_cli",
  );
  const missingCline = tier3MissingSummary.providers.find(
    (p) => p.id === "cline_cli",
  );
  assert.ok(missingContinue && missingGoose && missingCline);
  assert.match(missingContinue.suggestedFix ?? "", /CONTINUE_CLI_PATH/);
  assert.match(missingGoose.suggestedFix ?? "", /GOOSE_CLI_PATH/);
  assert.match(missingCline.suggestedFix ?? "", /CLINE_CLI_PATH/);

  // Arg safety guards for Continue, Goose, and Cline
  assert.deepEqual(
    assertSafeContinueArgs(["-p", "Reply OK", "--readonly", "--format", "json"]),
    ["-p", "Reply OK", "--readonly", "--format", "json"],
  );
  assert.throws(
    () =>
      assertSafeContinueArgs([
        "-p",
        "Reply OK",
        "--readonly",
        "--format",
        "json",
        "--auto",
      ]),
    /forbids/i,
  );
  assert.throws(
    () =>
      assertSafeContinueArgs([
        "-p",
        "Reply OK",
        "--readonly",
        "--format",
        "json",
        "--allow",
        "Write",
      ]),
    /forbids/i,
  );
  assert.throws(
    () => assertSafeContinueArgs(["-p", "Reply OK", "--format", "json"]),
    /requires --readonly/i,
  );

  assert.deepEqual(
    assertSafeGooseArgs([
      "run",
      "--no-session",
      "--output-format",
      "json",
      "--text",
      "Reply OK",
    ]),
    ["run", "--no-session", "--output-format", "json", "--text", "Reply OK"],
  );
  for (const forbiddenGoose of [
    "--with-extension",
    "--with-builtin",
    "--with-remote-extension",
    "--auto",
  ]) {
    assert.throws(
      () =>
        assertSafeGooseArgs([
          "run",
          "--no-session",
          "--output-format",
          "json",
          "--text",
          "Reply OK",
          forbiddenGoose,
        ]),
      /forbids/i,
    );
  }
  assert.throws(
    () =>
      assertSafeGooseArgs(["run", "--output-format", "json", "--text", "Reply OK"]),
    /requires --no-session/i,
  );

  assert.deepEqual(
    assertSafeClineArgs(["--plan", "--json", "--auto-approve", "false", "Reply OK"]),
    ["--plan", "--json", "--auto-approve", "false", "Reply OK"],
  );
  for (const forbiddenCline of ["-y", "--yolo", "--auto-approve=true"]) {
    assert.throws(
      () =>
        assertSafeClineArgs([
          "--plan",
          "--json",
          "--auto-approve",
          "false",
          forbiddenCline,
          "Reply OK",
        ]),
      /forbids/i,
    );
  }
  assert.throws(
    () =>
      assertSafeClineArgs(["--json", "--auto-approve", "false", "Reply OK"]),
    /requires --plan/i,
  );

  assert.equal(
    extractCursorAgentJsonText('{"type":"run_result","text":"OK"}'),
    "OK",
  );

  // Live-mocked smoke, env isolation (including GOOSE_MODE=chat), and openLogin
  const recordedCalls: {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
  }[] = [];
  const recordedLogins: { command: string; args: string[] }[] = [];
  const liveTier3 = createTier3CliAdapters({
    env: {
      NODE_ENV: "development",
      PATH: "/usr/bin",
      GOOSE_MODE: "auto",
      CONTINUE_API_KEY: "cnt_keep_me",
      GROK_BUILD_API_KEY: "grok_drop_me",
      PANDEV_API_KEY: "pandev_drop_me",
    },
    platform: "linux",
    fileExists: async () => false,
    commandOnPath: async () => true,
    runVersionCommand: async () => ({
      code: 0,
      stdout: "1.0.0",
      stderr: "",
      timedOut: false,
    }),
    runSmokeProcess: async (command, args, options) => {
      recordedCalls.push({ command, args, env: options.env });
      const stdout =
        command === "cline"
          ? '{"type":"run_result","text":"OK"}'
          : '{"type":"result","result":"OK"}';
      return { code: 0, stdout, stderr: "", timedOut: false };
    },
    launchLoginProcess: (command, args) => {
      recordedLogins.push({ command, args });
    },
  });

  for (const id of ["continue_cli", "goose_cli", "cline_cli"]) {
    const adapter = liveTier3.find((a) => a.id === id)!;
    const smoke = await adapter.test!();
    assert.equal(smoke.ok, true, `${id} smoke should pass`);
    assert.equal(smoke.status, "passed");
    await adapter.openLogin!();
  }

  const continueCall = recordedCalls.find((c) => c.command === "cn")!;
  assert.equal(continueCall.args.includes("--readonly"), true);
  assert.equal(continueCall.env.GROK_BUILD_API_KEY, undefined);
  assert.equal(continueCall.env.PANDEV_API_KEY, undefined);

  const gooseCall = recordedCalls.find((c) => c.command === "goose")!;
  assert.equal(gooseCall.args.includes("--no-session"), true);
  assert.equal(gooseCall.env.GOOSE_MODE, "chat");
  assert.equal(gooseCall.env.GROK_BUILD_API_KEY, undefined);

  const clineCall = recordedCalls.find((c) => c.command === "cline")!;
  assert.equal(clineCall.args.includes("--plan"), true);
  assert.equal(clineCall.args.includes("--json"), true);
  assert.equal(clineCall.args[clineCall.args.indexOf("--auto-approve") + 1], "false");

  assert.deepEqual(recordedLogins, [
    { command: "cn", args: ["login"] },
    { command: "goose", args: ["configure"] },
    { command: "cline", args: ["auth"] },
  ]);

  // Hosted production gate (production_rejected) blocks ALL 4 Tier-3 adapters without spawning
  for (const hostedEnv of [
    { VERCEL: "1", NODE_ENV: "development" },
    { NODE_ENV: "production" },
  ]) {
    let spawnedHosted = false;
    const hostedTier3 = createTier3CliAdapters({
      env: { ...hostedEnv, PATH: "/usr/bin" },
      platform: "linux",
      fileExists: async () => {
        spawnedHosted = true;
        return true;
      },
      commandOnPath: async () => {
        spawnedHosted = true;
        return true;
      },
      runSmokeProcess: async () => {
        spawnedHosted = true;
        return { code: 0, stdout: "OK", stderr: "", timedOut: false };
      },
    });
    for (const adapter of hostedTier3) {
      const smoke = await adapter.test!();
      assert.equal(smoke.ok, false);
      assert.equal(smoke.status, "blocked");
      assert.equal(smoke.errorCategory, "policy_blocked");
      assert.match(smoke.message, /production_rejected/);
      await assert.rejects(adapter.openLogin!(), /production_rejected/);
    }
    assert.equal(spawnedHosted, false);
  }

  for (const id of ["continue_cli", "goose_cli", "cline_cli"]) {
    assert.deepEqual(getProviderRoutingTags(id, "agent_cli"), ["code_edit"]);
    const sanitized = buildSanitizedCliEnv(id, {
      CONTINUE_API_KEY: "cnt_keep",
      GROK_BUILD_API_KEY: "grok_drop",
      PANDEV_API_KEY: "pandev_drop",
    });
    assert.equal(sanitized.GROK_BUILD_API_KEY, undefined);
    assert.equal(sanitized.PANDEV_API_KEY, undefined);
  }

  const scrubbedTier3 = sanitizeProviderText(
    [
      "~/.continue/config.yaml",
      "/home/alicedev/.goose/config.yaml",
      "C:\\Users\\AliceDev\\.cline\\secrets.json",
      "CONTINUE_API_KEY=cnt_secret_999",
    ].join("\n"),
    { USERPROFILE: "C:\\Users\\AliceDev", HOME: "/home/alicedev" },
  );
  assert.equal(scrubbedTier3.includes("AliceDev"), false);
  assert.equal(scrubbedTier3.includes("config.yaml"), false);
  assert.equal(scrubbedTier3.includes("secrets.json"), false);
  assert.equal(scrubbedTier3.includes("cnt_secret_999"), false);

  clearProviderSmokeStates();
  clearProviderEvents();
  console.log("Tier 3 CLI adapter tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
