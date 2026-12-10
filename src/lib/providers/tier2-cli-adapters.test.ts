import assert from "node:assert/strict";
import {
  clearProviderSmokeStates,
  createProviderRegistry,
  createTier2CliAdapters,
} from "@/lib/providers";
import {
  MAX_CLI_NDJSON_BYTES,
  extractOpenCodeNdjsonText,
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

  // 1. Missing binaries cleanly report missing status and deterministic suggestedFix
  const missingAdapters = createTier2CliAdapters({
    env: { NODE_ENV: "development", PATH: "/usr/bin" },
    fileExists: async () => false,
    commandOnPath: async () => false,
  });
  const missingOpenCode = missingAdapters.find((a) => a.id === "opencode_cli");
  const missingAider = missingAdapters.find((a) => a.id === "aider_cli");
  assert.ok(missingOpenCode && missingAider);

  const missingReg = createProviderRegistry([missingOpenCode, missingAider]);
  const missingSummary = await missingReg.discoverAll({
    env: { AI_PROVIDER: "opencode_cli" },
  });
  assert.equal(missingSummary.installedCount, 0);
  assert.equal(missingSummary.missingCount, 2);

  const ocMissingCard = missingSummary.providers.find(
    (p) => p.id === "opencode_cli",
  );
  const aiderMissingCard = missingSummary.providers.find(
    (p) => p.id === "aider_cli",
  );
  assert.ok(ocMissingCard && aiderMissingCard);
  assert.equal(ocMissingCard.installed, false);
  assert.equal(ocMissingCard.status, "missing");
  assert.equal(ocMissingCard.commandSource, "missing");
  assert.match(ocMissingCard.suggestedFix ?? "", /OPENCODE_CLI_PATH/);
  assert.deepEqual(ocMissingCard.capabilities, [
    "headless_text",
    "json_output",
    "local_only",
  ]);
  assert.equal(ocMissingCard.supportsLogin, true);

  assert.equal(aiderMissingCard.installed, false);
  assert.equal(aiderMissingCard.status, "missing");
  assert.equal(aiderMissingCard.commandSource, "missing");
  assert.match(aiderMissingCard.suggestedFix ?? "", /AIDER_CLI_PATH/);
  assert.deepEqual(aiderMissingCard.capabilities, [
    "headless_text",
    "local_only",
    "file_tools",
  ]);
  assert.equal(aiderMissingCard.supportsLogin, false);

  // 2. OpenCode bounded NDJSON event parser
  const sampleNdjson = [
    '\u001b[36m{"type":"step_start","part":{"type":"step-start"}}\u001b[0m',
    '{"type":"reasoning","part":{"type":"reasoning","text":"hidden reasoning"}}',
    '{"type":"tool_use","part":{"type":"tool","text":"tool noise"}}',
    '{"type":"text","part":{"id":"1","type":"text","text":"O"}}',
    '{"type":"text","delta":{"text":"K"}}',
    '{"type":"step_finish","part":{"type":"step-finish","reason":"stop"}}',
  ].join("\n");
  assert.equal(extractOpenCodeNdjsonText(sampleNdjson), "OK");

  assert.throws(
    () => extractOpenCodeNdjsonText("x".repeat(MAX_CLI_NDJSON_BYTES + 64)),
    /maximum size limit/i,
  );

  // 3. Mocked OpenCode smoke test + generate + leak sanitization
  const capturedInvocations: Array<{
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
  }> = [];
  const expectedOpenCodeDisplay =
    process.platform === "win32" ? "opencode.exe" : "opencode";
  const secretEnv = {
    NODE_ENV: "development",
    PATH: "/usr/bin",
    USERPROFILE: "C:\\Users\\AliceDev",
    HOME: "/home/alicedev",
    PANDEV_API_KEY: "pandev_secret_999",
    GH_TOKEN: "ghp_secret_1234567890",
    OPENCODE_CLI_PATH:
      process.platform === "win32"
        ? "C:\\Users\\AliceDev\\bin\\opencode.exe"
        : "/home/alicedev/bin/opencode",
  };

  let opencodeMode: "ok" | "error_event" | "oversized" | "generate" = "ok";
  const presentAdapters = createTier2CliAdapters({
    env: secretEnv,
    fileExists: async (p) => p === secretEnv.OPENCODE_CLI_PATH,
    commandOnPath: async (cmd) => cmd === "aider",
    runVersionCommand: async (cmd) => ({
      code: 0,
      stdout: cmd.includes("opencode")
        ? "opencode 0.4.2 (C:\\Users\\AliceDev\\.opencode\\config.json)"
        : "aider 0.82.0 (/home/alicedev/.aider/analytics.json)",
      stderr: "",
      timedOut: false,
    }),
    runSmokeProcess: async (command, args, options) => {
      capturedInvocations.push({ command, args, env: options.env });
      if (command.includes("opencode")) {
        if (opencodeMode === "error_event") {
          return {
            code: 0,
            stdout:
              '{"type":"error","error":{"message":"Unauthorized: OPENCODE_API_KEY=oc_secret_val for alice@corp.example"}}',
            stderr: "",
            timedOut: false,
          };
        }
        if (opencodeMode === "oversized") {
          return {
            code: 0,
            stdout: "a".repeat(MAX_CLI_NDJSON_BYTES + 128),
            stderr: "",
            timedOut: false,
          };
        }
        if (opencodeMode === "generate") {
          return {
            code: 0,
            stdout: [
              '{"type":"step_start"}',
              '{"type":"text","part":{"type":"text","text":"Hello "}}',
              '{"type":"text","part":{"type":"text","text":"OpenCode!"}}',
            ].join("\n"),
            stderr: "",
            timedOut: false,
          };
        }
        return {
          code: 0,
          stdout: sampleNdjson,
          stderr: "",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: "OK\n",
        stderr: "",
        timedOut: false,
      };
    },
  });

  const opencode = presentAdapters.find((a) => a.id === "opencode_cli");
  const aider = presentAdapters.find((a) => a.id === "aider_cli");
  assert.ok(opencode && aider);

  const ocDisc = await opencode.discover({ forceRefresh: true });
  assert.equal(ocDisc.installed, true);
  assert.equal(ocDisc.commandSource, "explicit");
  assert.equal(ocDisc.commandDisplay, expectedOpenCodeDisplay);
  assert.equal(JSON.stringify(ocDisc).includes("AliceDev"), false);
  assert.equal(JSON.stringify(ocDisc).includes("alicedev"), false);

  const ocSmoke = await opencode.test!();
  assert.equal(ocSmoke.ok, true);
  assert.equal(ocSmoke.status, "passed");
  assert.equal(ocSmoke.outputPreview, "OK");
  assert.deepEqual(capturedInvocations[0].args, [
    "run",
    "--format",
    "json",
    "Reply exactly: OK",
  ]);
  assert.equal(capturedInvocations[0].env.PANDEV_API_KEY, undefined);
  assert.equal(capturedInvocations[0].env.GH_TOKEN, undefined);

  opencodeMode = "error_event";
  const ocErrSmoke = await opencode.test!();
  assert.equal(ocErrSmoke.ok, false);
  assert.equal(ocErrSmoke.errorCategory, "not_signed_in");
  assert.equal(ocErrSmoke.message.includes("oc_secret_val"), false);
  assert.equal(ocErrSmoke.message.includes("alice@corp.example"), false);

  opencodeMode = "oversized";
  const ocOversizedSmoke = await opencode.test!();
  assert.equal(ocOversizedSmoke.ok, false);
  assert.match(ocOversizedSmoke.message, /maximum size limit/i);

  opencodeMode = "generate";
  const ocChunks: string[] = [];
  for await (const ev of opencode.generate!({
    prompt: "Say hello",
    context: "",
    citations: [],
    timeoutMs: 5_000,
  })) {
    if (ev.type === "text") ocChunks.push(ev.text);
  }
  assert.equal(ocChunks.join(""), "Hello OpenCode!");

  // 4. Aider no-write dry-run guard + permission_required mapping
  let aiderMode: "ok" | "prompt_nonzero" | "prompt_zero" = "ok";
  const aiderCapturedArgs: string[][] = [];
  const aiderAdapters = createTier2CliAdapters({
    env: {
      NODE_ENV: "development",
      PATH: "/usr/bin",
      USERPROFILE: "C:\\Users\\AliceDev",
      HOME: "/home/alicedev",
    },
    fileExists: async () => false,
    commandOnPath: async (cmd) => cmd === "aider",
    runVersionCommand: async () => ({
      code: 0,
      stdout: "aider 0.82.0",
      stderr: "",
      timedOut: false,
    }),
    runSmokeProcess: async (_command, args) => {
      aiderCapturedArgs.push(args);
      if (aiderMode === "prompt_nonzero") {
        return {
          code: 1,
          stdout: "Add C:\\Users\\AliceDev\\.aider\\notes.md to the chat? (Y)es/(N)o [Yes]:",
          stderr: "EOFError: EOF when reading a line",
          timedOut: false,
        };
      }
      if (aiderMode === "prompt_zero") {
        return {
          code: 0,
          stdout: "Create new file? (Y)es/(N)o [Yes]:",
          stderr: "",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: "OK\n",
        stderr: "",
        timedOut: false,
      };
    },
  });

  const aiderGuard = aiderAdapters.find((a) => a.id === "aider_cli");
  assert.ok(aiderGuard);
  const aiderOk = await aiderGuard.test!();
  assert.equal(aiderOk.ok, true);
  assert.equal(aiderOk.status, "passed");
  assert.deepEqual(aiderCapturedArgs[0], [
    "--message",
    "Reply exactly: OK",
    "--no-auto-commits",
    "--dry-run",
    "--no-git",
  ]);
  for (const forbidden of ["--yes", "--yes-always", "-y", "--auto-commits"]) {
    assert.equal(aiderCapturedArgs[0].includes(forbidden), false);
  }

  aiderMode = "prompt_nonzero";
  const aiderPrompt1 = await aiderGuard.test!();
  assert.equal(aiderPrompt1.ok, false);
  assert.equal(aiderPrompt1.status, "blocked");
  assert.equal(aiderPrompt1.errorCategory, "permission_required");
  assert.equal(aiderPrompt1.message.includes("AliceDev"), false);

  const aiderStatusBlocked = await aiderGuard.getStatus();
  assert.equal(aiderStatusBlocked.status, "blocked");
  assert.match(aiderStatusBlocked.suggestedFix ?? "", /permissions/i);

  aiderMode = "prompt_zero";
  const aiderPrompt2 = await aiderGuard.test!();
  assert.equal(aiderPrompt2.ok, false);
  assert.equal(aiderPrompt2.status, "blocked");
  assert.equal(aiderPrompt2.errorCategory, "permission_required");

  // generate() maps interactive prompt to permission_required and generateStream does not fall back
  const genEvents = [];
  for await (const ev of aiderGuard.generate!({
    prompt: "Edit file",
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
    process.env.AI_PROVIDER = "aider_cli";
    process.env.AI_PROVIDER_FALLBACK_ORDER = "opencode_cli";
    const permRegistry = createProviderRegistry([aiderGuard, opencode]);
    await assert.rejects(async () => {
      for await (const chunk of generateStream("q", [], {
        registry: permRegistry,
        allowAgentCli: true,
      })) {
        void chunk;
      }
    }, /permission/i);
    const [permEvent] = listProviderEvents();
    assert.equal(permEvent.providerId, "aider_cli");
    assert.equal(permEvent.status, "error");
    assert.equal(permEvent.errorCategory, "policy");
  } finally {
    if (prevAi === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = prevAi;
    if (prevFallback === undefined) delete process.env.AI_PROVIDER_FALLBACK_ORDER;
    else process.env.AI_PROVIDER_FALLBACK_ORDER = prevFallback;
  }

  // 5. Hosted production gate (production_rejected) blocks both Tier-2 adapters without spawning
  for (const hostedEnv of [
    { VERCEL: "1", NODE_ENV: "development" },
    { NODE_ENV: "production" },
  ]) {
    let spawnedInHosted = false;
    const hostedAdapters = createTier2CliAdapters({
      env: { ...hostedEnv, PATH: "/usr/bin" },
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
        return { code: 0, stdout: "1.0.0", stderr: "", timedOut: false };
      },
      runSmokeProcess: async () => {
        spawnedInHosted = true;
        return { code: 0, stdout: "OK", stderr: "", timedOut: false };
      },
      launchLoginProcess: () => {
        spawnedInHosted = true;
      },
    });

    for (const adapter of hostedAdapters) {
      const disc = await adapter.discover({ forceRefresh: true });
      assert.equal(disc.installed, false);
      assert.equal(disc.commandSource, "missing");
      assert.match(disc.warnings[0] ?? "", /production_rejected/);

      const status = await adapter.getStatus({ forceRefresh: true });
      assert.equal(status.status, "blocked");
      assert.match(status.message, /production_rejected/);
      assert.match(status.suggestedFix ?? "", /localhost/i);

      const smoke = await adapter.test!();
      assert.equal(smoke.ok, false);
      assert.equal(smoke.status, "blocked");
      assert.equal(smoke.errorCategory, "policy_blocked");
      assert.match(smoke.message, /production_rejected/);

      if (adapter.openLogin) {
        await assert.rejects(adapter.openLogin(), /production_rejected/);
      }

      const hostedGenEvents = [];
      for await (const ev of adapter.generate!({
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
    }
    assert.equal(
      spawnedInHosted,
      false,
      "Hosted production must never probe or spawn Tier-2 local CLI binaries",
    );

    // Setup Doctor surfaces deterministic suggestedFix for production_rejected
    const hostedRegistry = createProviderRegistry(hostedAdapters);
    const hostedSummary = await hostedRegistry.discoverAll({
      env: { AI_PROVIDER: "opencode_cli" },
    });
    const doctorReport = buildSetupDoctorReport({
      env: {
        WORKSPACE_ROOT: "C:\\w",
        SKILLS_DIR: "skills",
        LLM_PROVIDER: "anthropic_api",
        AI_PROVIDER: "opencode_cli",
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

  // 6. Routing tags, UI panel helpers, and sanitization coverage
  assert.deepEqual(
    getProviderRoutingTags("opencode_cli", "agent_cli"),
    ["code_edit"],
  );
  assert.deepEqual(
    getProviderRoutingTags("aider_cli", "agent_cli"),
    ["code_edit"],
  );
  assert.equal(providerStatusLabel("blocked"), "Local-only");
  assert.equal(providerStatusTone("blocked"), "warn");
  assert.equal(providerCapabilityLabel("file_tools"), "File tools");
  assert.equal(providerCapabilityLabel("json_output"), "JSON output");
  const groups = groupProvidersByCategory([
    { id: "opencode_cli", kind: "agent_cli" as const },
    { id: "aider_cli", kind: "agent_cli" as const },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "Local Subscription CLIs");

  const leaked = [
    "C:\\Users\\AliceDev\\.opencode\\auth.json",
    "/home/alicedev/.local/share/opencode/storage.json",
    "/Users/bobsmith/.aider/history.txt",
    "AIDER_API_KEY=secret_aider_value_123",
  ].join("\n");
  const scrubbed = sanitizeProviderText(leaked, {
    USERPROFILE: "C:\\Users\\AliceDev",
    HOME: "/home/alicedev",
  });
  assert.equal(scrubbed.includes("AliceDev"), false);
  assert.equal(scrubbed.includes("alicedev"), false);
  assert.equal(scrubbed.includes("bobsmith"), false);
  assert.equal(scrubbed.includes("secret_aider_value_123"), false);
  assert.equal(scrubbed.includes("storage.json"), false);
  assert.equal(scrubbed.includes("history.txt"), false);

  clearProviderSmokeStates();
  clearProviderEvents();
  console.log("Tier 2 CLI adapter tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
