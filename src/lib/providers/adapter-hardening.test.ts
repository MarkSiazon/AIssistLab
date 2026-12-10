import assert from "node:assert/strict";
import {
  clearProviderSmokeStates,
  createLiteLlmAdapter,
  createOllamaAdapter,
  createPanDevGatewayAdapter,
  createTier1CliAdapters,
  sanitizeProviderText,
  validateProviderEndpoint,
} from "@/lib/providers";
import { extractCliOutputText } from "@/lib/providers/adapters/cli-adapter";
import {
  MAX_STREAM_BUFFER_BYTES,
  fetchWithTimeout,
  readBoundedResponseText,
  streamOpenAiChatResponse,
} from "@/lib/providers/http-endpoint";

async function main() {
  clearProviderSmokeStates();

  // 1. SSRF, metadata, unspecified, and IPv4-mapped IPv6 bypass blocking
  const blockedUrls = [
    "http://0.0.0.0:11434/v1",
    "http://[::]:11434/v1",
    "http://100.100.100.200/latest/meta-data",
    "http://metadata/computeMetadata/v1/",
    "http://[fd00:ec2::254]/latest/meta-data",
    "http://[::ffff:127.0.0.1]:11434/v1",
    "http://[::ffff:169.254.169.254]/latest",
    "http://[::ffff:0.0.0.0]/v1",
  ];
  for (const url of blockedUrls) {
    for (const policy of ["loopback_only", "https_or_loopback"] as const) {
      assert.equal(
        validateProviderEndpoint(url, policy).ok,
        false,
        `Expected ${url} to be rejected under ${policy}`,
      );
    }
  }

  // 2. fetchWithTimeout defaults redirect to "error" to prevent SSRF redirect bypasses
  let capturedRedirect: RequestRedirect | undefined;
  await fetchWithTimeout(
    (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedRedirect = init?.redirect;
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
    "https://example.com/v1",
    { method: "GET" },
    5_000,
  );
  assert.equal(capturedRedirect, "error");

  // 3. streamOpenAiChatResponse parses trailing data line without trailing newline
  const noTrailingNlStream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"choices":[{"delta":{"content":"First "}}]}\ndata: {"choices":[{"delta":{"content":"Last"}}]}',
        ),
      );
      controller.close();
    },
  });
  const sseChunks: string[] = [];
  for await (const part of streamOpenAiChatResponse(
    new Response(noTrailingNlStream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
  )) {
    sseChunks.push(part);
  }
  assert.equal(sseChunks.join(""), "First Last");

  // 4. streamOpenAiChatResponse cancels stream on early consumer break
  let cancelled = false;
  const cancellableStream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"choices":[{"delta":{"content":"One"}}]}\n',
        ),
      );
    },
    cancel() {
      cancelled = true;
    },
  });
  for await (const part of streamOpenAiChatResponse(
    new Response(cancellableStream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
  )) {
    assert.equal(part, "One");
    break;
  }
  assert.equal(cancelled, true);

  // 5. streamOpenAiChatResponse enforces MAX_STREAM_BUFFER_BYTES
  const oversizedChunk = new Uint8Array(MAX_STREAM_BUFFER_BYTES + 128).fill(0x61);
  const oversizedStream = new ReadableStream({
    start(controller) {
      controller.enqueue(oversizedChunk);
      controller.close();
    },
  });
  await assert.rejects(async () => {
    for await (const chunk of streamOpenAiChatResponse(
      new Response(oversizedStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    )) {
      void chunk;
    }
  }, /maximum size limit/i);

  // 6. Ollama NDJSON cancels reader on early break and enforces buffer cap
  let ollamaCancelled = false;
  const ollama = createOllamaAdapter({
    env: {},
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "llama3.2" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      assert.equal(init?.redirect, "error");
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('{"message":{"content":"Hi"},"done":false}\n'),
          );
        },
        cancel() {
          ollamaCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson" },
      });
    }) as typeof fetch,
  });
  for await (const ev of ollama.generate!({
    prompt: "Hi",
    citations: [],
    timeoutMs: 5_000,
  })) {
    if (ev.type === "text") break;
  }
  assert.equal(ollamaCancelled, true);

  // 7. readBoundedResponseText caps large error bodies safely
  const hugeErrStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4096).fill(0x78));
      controller.close();
    },
  });
  const bounded = await readBoundedResponseText(
    new Response(hugeErrStream, { status: 500 }),
    128,
  );
  assert.equal(bounded.length, 128);

  // 8. PanDev gateway rejects invalid endpoints before fetching
  let pandevFetched = false;
  const pandevBad = createPanDevGatewayAdapter({
    env: { PANDEV_API_BASE: "http://169.254.169.254/v1" },
    fetchImpl: (async () => {
      pandevFetched = true;
      return new Response("unexpected", { status: 200 });
    }) as typeof fetch,
  });
  const badStatus = await pandevBad.getStatus();
  assert.equal(badStatus.status, "failed");
  const badTest = await pandevBad.test!();
  assert.equal(badTest.ok, false);
  assert.equal(badTest.errorCategory, "policy_blocked");
  await assert.rejects(async () => {
    for await (const ev of pandevBad.generate!({
      prompt: "test",
      citations: [],
      timeoutMs: 5_000,
    })) {
      void ev;
    }
  });
  assert.equal(pandevFetched, false);

  // 9. LiteLLM passes redirect: "error" through fetchWithTimeout
  let litellmRedirect: RequestRedirect | undefined;
  const litellm = createLiteLlmAdapter({
    env: { LITELLM_API_KEY: "litellm_test_key_12345" },
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      litellmRedirect = init?.redirect;
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
  });
  await litellm.discover({ forceRefresh: true });
  assert.equal(litellmRedirect, "error");

  // 10. extractCliOutputText strips ANSI and parses JSON response fields
  assert.equal(extractCliOutputText("\u001b[32mOK\u001b[0m\n"), "OK");
  assert.equal(
    extractCliOutputText(
      '\u001b[36m{"response":"OK","stats":{"tokens":12}}\u001b[0m',
    ),
    "OK",
  );
  assert.equal(
    extractCliOutputText('{"message":{"content":"Hello from CLI"}}'),
    "Hello from CLI",
  );

  // 11. Tier 1 CLI generate aborts cleanly when abortSignal is already aborted
  let cliSpawned = false;
  const adapters = createTier1CliAdapters({
    env: { PATH: "/usr/bin" },
    fileExists: async () => false,
    commandOnPath: async (cmd) => cmd === "gemini",
    runVersionCommand: async () => ({
      code: 0,
      stdout: "1.0.0",
      stderr: "",
      timedOut: false,
    }),
    runSmokeProcess: async () => {
      cliSpawned = true;
      return { code: 0, stdout: "OK", stderr: "", timedOut: false };
    },
  });
  const gemini = adapters.find((a) => a.id === "gemini_cli");
  assert.ok(gemini?.generate && gemini?.test);
  const abortController = new AbortController();
  abortController.abort();
  await assert.rejects(async () => {
    for await (const ev of gemini.generate!({
      prompt: "hi",
      citations: [],
      timeoutMs: 5_000,
      abortSignal: abortController.signal,
    })) {
      void ev;
    }
  }, /aborted/i);
  assert.equal(cliSpawned, false);

  // 12. sanitizeProviderText scrubs ANSI, JWTs, URL creds, query secrets, and extra key prefixes
  const dirtyText = [
    "\u001b[31mError\u001b[0m calling https://alice:superpass@api.example.com/v1?api_key=secret123&mode=1",
    "JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.signaturepart123",
    "Keys gsk_abc123456789 xai-abc123456789 hf_abc123456789 nvapi-abc123456789",
  ].join(" ");
  const cleanText = sanitizeProviderText(dirtyText);
  assert.equal(cleanText.includes("\u001b"), false);
  assert.equal(cleanText.includes("superpass"), false);
  assert.equal(cleanText.includes("secret123"), false);
  assert.equal(cleanText.includes("signaturepart123"), false);
  assert.equal(cleanText.includes("gsk_abc123456789"), false);
  assert.equal(cleanText.includes("xai-abc123456789"), false);
  assert.equal(cleanText.includes("hf_abc123456789"), false);
  assert.equal(cleanText.includes("nvapi-abc123456789"), false);
  assert.equal(cleanText.includes("[redacted-jwt]"), true);

  const longOut = sanitizeProviderText("x".repeat(5000));
  assert.equal(longOut.length, 4003);
  assert.equal(longOut.endsWith("..."), true);

  clearProviderSmokeStates();
  console.log("Adapter hardening tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
