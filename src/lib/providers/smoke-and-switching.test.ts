import assert from "node:assert/strict";
import {
  buildSanitizedCliEnv,
  categorizeSmokeFailure,
  clearProviderSmokeStates,
  createAnthropicApiAdapter,
  createPanDevGatewayAdapter,
  createTier1CliAdapters,
  sanitizeProviderDetails,
} from "@/lib/providers";
import { DEFAULT_PANDEV_API_BASE } from "@/lib/providers/adapters/pandev-gateway";

async function main() {
  clearProviderSmokeStates();

  // 1. Provider-specific sanitized child env strips conflicting secrets
  const mixedEnv: Record<string, string> = {
    PATH: "/usr/bin",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    OPENAI_API_KEY: "sk-openai-secret",
    GEMINI_API_KEY: "AIzaSyGeminiSecretKey12345",
    GOOGLE_API_KEY: "AIzaSyGoogleSecretKey12345",
    PANDEV_API_KEY: "pandev_secret_123",
    GH_TOKEN: "ghp_secret_1234567890",
    KIRO_API_KEY: "kiro_secret_123",
  };

  const geminiEnv = buildSanitizedCliEnv("gemini_cli", mixedEnv);
  assert.equal(geminiEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(geminiEnv.OPENAI_API_KEY, undefined);
  assert.equal(geminiEnv.PANDEV_API_KEY, undefined);
  assert.equal(geminiEnv.GH_TOKEN, undefined);
  assert.equal(geminiEnv.KIRO_API_KEY, undefined);
  assert.equal(geminiEnv.PATH, "/usr/bin");

  const codexEnv = buildSanitizedCliEnv("codex_cli", mixedEnv);
  assert.equal(codexEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(codexEnv.GEMINI_API_KEY, undefined);
  assert.equal(codexEnv.PANDEV_API_KEY, undefined);

  const claudeEnv = buildSanitizedCliEnv("claude_code_cli", mixedEnv);
  assert.equal(claudeEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(claudeEnv.OPENAI_API_KEY, undefined);
  assert.equal(claudeEnv.PANDEV_API_KEY, undefined);

  // 2. Failure categorization covers all 6 categories
  assert.equal(
    categorizeSmokeFailure({ missingExecutable: true }).category,
    "missing_executable",
  );
  assert.equal(
    categorizeSmokeFailure({ rawOutput: "spawn gemini ENOENT" }).category,
    "missing_executable",
  );
  assert.equal(
    categorizeSmokeFailure({ timedOut: true }).category,
    "timeout",
  );
  assert.equal(
    categorizeSmokeFailure({ httpStatus: 401, rawOutput: "Unauthorized" }).category,
    "not_signed_in",
  );
  assert.equal(
    categorizeSmokeFailure({ rawOutput: "Please log in first" }).category,
    "not_signed_in",
  );
  assert.equal(
    categorizeSmokeFailure({ httpStatus: 403, rawOutput: "Forbidden by org policy" })
      .category,
    "policy_blocked",
  );
  assert.equal(
    categorizeSmokeFailure({ rawOutput: "Interactive approval required (TTY required)" })
      .category,
    "permission_required",
  );
  assert.equal(
    categorizeSmokeFailure({ rawOutput: "Unexpected exit code 2" }).category,
    "unknown",
  );

  // 3. Tier 1 CLI smoke test uses exact prompt, sanitized env, and sanitizes outputs
  let capturedArgs: string[] = [];
  let capturedEnv: NodeJS.ProcessEnv = {};
  let launchedLogin: { command: string; args: string[] } | null = null;

  const adapters = createTier1CliAdapters({
    env: mixedEnv,
    fileExists: async () => false,
    commandOnPath: async (cmd) => cmd === "gemini" || cmd === "codex",
    runVersionCommand: async () => ({
      code: 0,
      stdout: "1.0.0",
      stderr: "",
      timedOut: false,
    }),
    runSmokeProcess: async (_command, args, options) => {
      capturedArgs = args;
      capturedEnv = options.env;
      return {
        code: 0,
        stdout: "OK\n",
        stderr: "",
        timedOut: false,
      };
    },
    launchLoginProcess: (command, args) => {
      launchedLogin = { command, args };
    },
  });

  const gemini = adapters.find((a) => a.id === "gemini_cli");
  assert.ok(gemini && gemini.test && gemini.openLogin);
  const geminiSmoke = await gemini.test();
  assert.equal(geminiSmoke.ok, true);
  assert.equal(geminiSmoke.status, "passed");
  assert.equal(geminiSmoke.outputPreview, "OK");
  assert.equal(capturedArgs.includes("Reply exactly: OK"), true);
  assert.equal(capturedEnv.ANTHROPIC_API_KEY, undefined);

  const geminiStatusAfter = await gemini.getStatus();
  assert.equal(geminiStatusAfter.smokeState, "passed");
  assert.equal(geminiStatusAfter.status, "ready");

  const codex = adapters.find((a) => a.id === "codex_cli");
  assert.ok(codex && codex.openLogin);
  const codexLogin = await codex.openLogin();
  assert.equal(codexLogin.launched, true);
  assert.ok(launchedLogin);
  assert.deepEqual((launchedLogin as { command: string; args: string[] }).args, ["login"]);

  // 4. Tier 1 CLI missing executable returns missing_executable category
  const qwen = adapters.find((a) => a.id === "qwen_cli");
  assert.ok(qwen && qwen.test);
  const qwenSmoke = await qwen.test();
  assert.equal(qwenSmoke.ok, false);
  assert.equal(qwenSmoke.errorCategory, "missing_executable");

  // 5. PanDev gateway smoke test + streaming generation
  let lastFetchUrl = "";
  let lastFetchBody: Record<string, unknown> = {};
  let lastFetchHeaders: Record<string, string> = {};

  const pandev = createPanDevGatewayAdapter({
    env: {},
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      lastFetchUrl = String(input);
      lastFetchBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      lastFetchHeaders = (init?.headers ?? {}) as Record<string, string>;

      if (lastFetchBody.stream === true) {
        const sse = [
          'data: {"choices":[{"delta":{"reasoning_content":"secret chain of thought","content":""}}]}',
          'data: {"choices":[{"delta":{"reasoning_content":"more thinking","content":"Hello "}}]}',
          'data: {"choices":[{"delta":{"content":"PanDev!"}}]}',
          "data: [DONE]",
          "",
        ].join("\n");
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                reasoning_content: "internal thinking that must be ignored",
                content: "OK",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch,
  });

  assert.ok(pandev.test && pandev.generate);
  const pandevSmoke = await pandev.test();
  assert.equal(lastFetchUrl, `${DEFAULT_PANDEV_API_BASE}/chat/completions`);
  assert.equal(lastFetchBody.model, "auto");
  assert.deepEqual(lastFetchBody.chat_template_kwargs, { enable_thinking: false });
  assert.equal(lastFetchHeaders.Authorization, undefined);
  assert.equal(pandevSmoke.ok, true);
  assert.equal(pandevSmoke.status, "passed");
  assert.equal(pandevSmoke.outputPreview, "OK");

  const streamedChunks: string[] = [];
  for await (const ev of pandev.generate({
    prompt: "Say hi",
    context: "System context",
    citations: [],
    timeoutMs: 10_000,
  })) {
    if (ev.type === "text") streamedChunks.push(ev.text);
  }
  assert.equal(streamedChunks.join(""), "Hello PanDev!");
  assert.equal(streamedChunks.join("").includes("secret chain of thought"), false);

  // 6. PanDev gateway failure sanitization & categorization
  const pandevError = createPanDevGatewayAdapter({
    env: {
      PANDEV_API_BASE: "https://custom.pandev.example/v1",
      PANDEV_API_KEY: "pandev_secret_token_999",
    },
    fetchImpl: (async () =>
      new Response("Unauthorized: Bearer pandev_secret_token_999 for alice@corp.example", {
        status: 401,
      })) as typeof fetch,
  });
  const pandevErrResult = await pandevError.test!();
  assert.equal(pandevErrResult.ok, false);
  assert.equal(pandevErrResult.errorCategory, "not_signed_in");
  assert.equal(pandevErrResult.message.includes("pandev_secret_token_999"), false);
  assert.equal(pandevErrResult.message.includes("alice@corp.example"), false);

  // 7. Anthropic API smoke test missing key returns not_signed_in
  const anthropicMissing = createAnthropicApiAdapter({ getApiKey: () => "" });
  const anthropicSmoke = await anthropicMissing.test!();
  assert.equal(anthropicSmoke.ok, false);
  assert.equal(anthropicSmoke.errorCategory, "not_signed_in");

  // 8. sanitizeProviderDetails redacts sensitive keys and values
  const safeDetails = sanitizeProviderDetails(
    {
      email: "user@corp.example",
      note: "Loaded from C:\\Users\\AliceDev\\.gemini\\auth.json",
      apiKeyConfigured: true,
    },
    { USERPROFILE: "C:\\Users\\AliceDev" },
  );
  assert.equal(safeDetails?.email, "[redacted]");
  assert.equal(String(safeDetails?.note).includes("AliceDev"), false);
  assert.equal(safeDetails?.apiKeyConfigured, true);

  clearProviderSmokeStates();
  console.log("Provider smoke tests and PanDev gateway tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
