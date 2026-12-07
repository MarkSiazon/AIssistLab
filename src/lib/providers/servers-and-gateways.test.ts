import assert from "node:assert/strict";
import {
  clearProviderSmokeStates,
  createLiteLlmAdapter,
  createLmStudioAdapter,
  createOllamaAdapter,
  createOpenRouterAdapter,
  validateProviderEndpoint,
} from "@/lib/providers";
import {
  DEFAULT_LITELLM_BASE_URL,
  DEFAULT_OPENROUTER_BASE_URL,
} from "@/lib/providers/adapters/api-gateways";
import {
  DEFAULT_LM_STUDIO_BASE_URL,
  DEFAULT_OLLAMA_BASE_URL,
} from "@/lib/providers/adapters/local-model-servers";
import { groupProvidersByCategory } from "@/lib/ui/settings-providers-panel";

function sseResponse(lines: string[]): Response {
  const payload = `${lines.join("\n")}\n`;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function ndjsonResponse(lines: string[]): Response {
  const payload = `${lines.join("\n")}\n`;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson" },
  });
}

async function main() {
  clearProviderSmokeStates();

  // 1. Endpoint validation policies
  assert.equal(
    validateProviderEndpoint("http://127.0.0.1:11434/", "loopback_only").ok,
    true,
  );
  assert.equal(
    validateProviderEndpoint("http://localhost:1234/v1", "loopback_only").ok,
    true,
  );
  assert.equal(
    validateProviderEndpoint("http://[::1]:11434", "loopback_only").ok,
    true,
  );
  assert.equal(
    validateProviderEndpoint("https://remote.example/v1", "loopback_only").ok,
    false,
  );
  assert.equal(
    validateProviderEndpoint("file:///etc/passwd", "loopback_only").ok,
    false,
  );
  assert.equal(
    validateProviderEndpoint("javascript:alert(1)", "https_or_loopback").ok,
    false,
  );
  assert.equal(
    validateProviderEndpoint("http://user:pass@127.0.0.1:11434", "loopback_only")
      .ok,
    false,
  );
  assert.equal(
    validateProviderEndpoint(
      "http://169.254.169.254/latest/meta-data",
      "https_or_loopback",
    ).ok,
    false,
  );
  assert.equal(
    validateProviderEndpoint("http://127.0.0.1:4000/v1", "https_or_loopback")
      .ok,
    true,
  );
  assert.equal(
    validateProviderEndpoint(
      "https://litellm.internal.example/v1",
      "https_or_loopback",
    ).ok,
    true,
  );
  assert.equal(
    validateProviderEndpoint(
      "http://litellm.internal.example/v1",
      "https_or_loopback",
    ).ok,
    false,
  );
  assert.equal(
    validateProviderEndpoint("https://openrouter.ai/api/v1", "https_only").ok,
    true,
  );
  assert.equal(
    validateProviderEndpoint("http://openrouter.ai/api/v1", "https_only").ok,
    false,
  );

  // 2. Ollama adapter: discovery (/api/tags), smoke test (/api/chat), streaming generation
  const ollamaCalls: string[] = [];
  const ollama = createOllamaAdapter({
    env: {},
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      ollamaCalls.push(url);
      if (url === `${DEFAULT_OLLAMA_BASE_URL}/api/tags`) {
        return new Response(
          JSON.stringify({ models: [{ name: "llama3.2:latest" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === `${DEFAULT_OLLAMA_BASE_URL}/api/chat`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          stream?: boolean;
          model?: string;
        };
        assert.equal(body.model, "llama3.2:latest");
        if (body.stream) {
          return ndjsonResponse([
            JSON.stringify({ message: { content: "Hello " }, done: false }),
            JSON.stringify({ message: { content: "Ollama!" }, done: true }),
          ]);
        }
        return new Response(
          JSON.stringify({ message: { content: "OK" }, done: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch,
  });

  const ollamaDiscovery = await ollama.discover({ forceRefresh: true });
  assert.equal(ollamaDiscovery.installed, true);
  assert.equal(ollamaDiscovery.commandSource, "server");
  assert.equal(ollamaDiscovery.versionDisplay, "1 local model");
  const ollamaStatus = await ollama.getStatus({ forceRefresh: true });
  assert.equal(ollamaStatus.status, "ready");
  assert.equal(ollamaStatus.sanitizedDetails?.modelCount, 1);

  const ollamaSmoke = await ollama.test!();
  assert.equal(ollamaSmoke.ok, true);
  assert.equal(ollamaSmoke.status, "passed");
  assert.equal(ollamaSmoke.outputPreview, "OK");

  const ollamaChunks: string[] = [];
  for await (const ev of ollama.generate!({
    prompt: "Hi",
    context: "System",
    citations: [],
    timeoutMs: 10_000,
  })) {
    if (ev.type === "text") ollamaChunks.push(ev.text);
  }
  assert.equal(ollamaChunks.join(""), "Hello Ollama!");
  assert.equal(
    ollamaCalls.includes(`${DEFAULT_OLLAMA_BASE_URL}/api/tags`),
    true,
  );

  // Ollama rejects non-loopback endpoint
  const ollamaRemote = createOllamaAdapter({
    env: { OLLAMA_BASE_URL: "https://remote-ollama.example" },
    fetchImpl: (async () => {
      throw new Error("Should not call fetch for blocked non-loopback URL");
    }) as typeof fetch,
  });
  const ollamaRemoteStatus = await ollamaRemote.getStatus();
  assert.equal(ollamaRemoteStatus.status, "blocked");
  const ollamaRemoteTest = await ollamaRemote.test!();
  assert.equal(ollamaRemoteTest.ok, false);
  assert.equal(ollamaRemoteTest.status, "blocked");

  // 3. LM Studio adapter: discovery (/models), smoke test (/chat/completions), streaming
  const lmStudio = createLmStudioAdapter({
    env: {},
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${DEFAULT_LM_STUDIO_BASE_URL}/models`) {
        return new Response(
          JSON.stringify({ data: [{ id: "qwen2.5-7b-instruct" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === `${DEFAULT_LM_STUDIO_BASE_URL}/chat/completions`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          stream?: boolean;
          model?: string;
        };
        assert.equal(body.model, "qwen2.5-7b-instruct");
        if (body.stream) {
          return sseResponse([
            'data: {"choices":[{"delta":{"content":"Hello "}}]}',
            'data: {"choices":[{"delta":{"content":"LM Studio!"}}]}',
            "data: [DONE]",
          ]);
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch,
  });

  const lmDiscovery = await lmStudio.discover({ forceRefresh: true });
  assert.equal(lmDiscovery.installed, true);
  assert.equal(lmDiscovery.commandSource, "server");
  const lmSmoke = await lmStudio.test!();
  assert.equal(lmSmoke.ok, true);
  assert.equal(lmSmoke.outputPreview, "OK");
  const lmChunks: string[] = [];
  for await (const ev of lmStudio.generate!({
    prompt: "Hi",
    context: "System",
    citations: [],
    timeoutMs: 10_000,
  })) {
    if (ev.type === "text") lmChunks.push(ev.text);
  }
  assert.equal(lmChunks.join(""), "Hello LM Studio!");

  // 4. LiteLLM adapter: /models + /health/liveliness fallback + bearer key never serialized
  const litellmSecret = "litellm_secret_key_998877";
  let capturedLiteLlmAuth = "";
  const litellm = createLiteLlmAdapter({
    env: {
      LITELLM_BASE_URL: DEFAULT_LITELLM_BASE_URL,
      LITELLM_API_KEY: litellmSecret,
      LITELLM_MODEL: "gpt-4o-mini",
    },
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.Authorization) capturedLiteLlmAuth = headers.Authorization;

      if (url === `${DEFAULT_LITELLM_BASE_URL}/models`) {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "http://127.0.0.1:4000/health/liveliness") {
        return new Response(JSON.stringify({ status: "healthy" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === `${DEFAULT_LITELLM_BASE_URL}/chat/completions`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          stream?: boolean;
        };
        if (body.stream) {
          return sseResponse([
            'data: {"choices":[{"delta":{"content":"Hello LiteLLM!"}}]}',
            "data: [DONE]",
          ]);
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch,
  });

  const litellmDiscovery = await litellm.discover({ forceRefresh: true });
  const litellmStatus = await litellm.getStatus({ forceRefresh: true });
  assert.equal(litellmDiscovery.installed, true);
  assert.equal(litellmDiscovery.versionDisplay, "Gateway healthy");
  assert.equal(litellmStatus.status, "ready");
  assert.equal(litellmStatus.sanitizedDetails?.apiKeyConfigured, true);
  const litellmPublicJson = JSON.stringify({ litellmDiscovery, litellmStatus });
  assert.equal(litellmPublicJson.includes(litellmSecret), false);

  const litellmSmoke = await litellm.test!();
  assert.equal(litellmSmoke.ok, true);
  assert.equal(capturedLiteLlmAuth, `Bearer ${litellmSecret}`);
  assert.equal(JSON.stringify(litellmSmoke).includes(litellmSecret), false);

  const litellmChunks: string[] = [];
  for await (const ev of litellm.generate!({
    prompt: "Hi",
    context: "System",
    citations: [],
    timeoutMs: 10_000,
  })) {
    if (ev.type === "text") litellmChunks.push(ev.text);
  }
  assert.equal(litellmChunks.join(""), "Hello LiteLLM!");

  // 5. OpenRouter adapter: auth-presence only on discover, /models + /chat/completions on test, never serializes key
  const openRouterSecret = "sk-or-v1-supersecretkey1234567890";
  let openRouterPassiveCalls = 0;
  const openRouterMissing = createOpenRouterAdapter({
    env: {},
    fetchImpl: (async () => {
      openRouterPassiveCalls += 1;
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch,
  });
  const orMissingDiscovery = await openRouterMissing.discover();
  const orMissingStatus = await openRouterMissing.getStatus();
  assert.equal(orMissingDiscovery.installed, false);
  assert.equal(orMissingStatus.status, "needs_auth");
  assert.equal(orMissingStatus.authState, "needs_key");
  assert.equal(openRouterPassiveCalls, 0);
  const orMissingTest = await openRouterMissing.test!();
  assert.equal(orMissingTest.ok, false);
  assert.equal(orMissingTest.errorCategory, "not_signed_in");
  assert.equal(openRouterPassiveCalls, 0);

  const openRouterUrls: string[] = [];
  const openRouter = createOpenRouterAdapter({
    env: {
      OPENROUTER_API_KEY: openRouterSecret,
      OPENROUTER_MODEL: "openai/gpt-4o-mini",
    },
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      openRouterUrls.push(url);
      if (url === `${DEFAULT_OPENROUTER_BASE_URL}/models`) {
        return new Response(
          JSON.stringify({ data: [{ id: "openai/gpt-4o-mini" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === `${DEFAULT_OPENROUTER_BASE_URL}/chat/completions`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          stream?: boolean;
        };
        if (body.stream) {
          return sseResponse([
            'data: {"choices":[{"delta":{"content":"Hello OpenRouter!"}}]}',
            "data: [DONE]",
          ]);
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch,
  });

  const orDiscovery = await openRouter.discover();
  const orStatus = await openRouter.getStatus();
  assert.equal(orDiscovery.installed, true);
  assert.equal(orStatus.status, "ready");
  assert.equal(openRouterUrls.length, 0, "Passive discovery must not call remote OpenRouter API");
  assert.equal(
    JSON.stringify({ orDiscovery, orStatus }).includes(openRouterSecret),
    false,
  );

  const orSmoke = await openRouter.test!();
  assert.equal(orSmoke.ok, true);
  assert.equal(
    openRouterUrls.includes(`${DEFAULT_OPENROUTER_BASE_URL}/models`),
    true,
  );
  assert.equal(
    openRouterUrls.includes(`${DEFAULT_OPENROUTER_BASE_URL}/chat/completions`),
    true,
  );
  assert.equal(JSON.stringify(orSmoke).includes(openRouterSecret), false);

  const orChunks: string[] = [];
  for await (const ev of openRouter.generate!({
    prompt: "Hi",
    context: "System",
    citations: [],
    timeoutMs: 10_000,
  })) {
    if (ev.type === "text") orChunks.push(ev.text);
  }
  assert.equal(orChunks.join(""), "Hello OpenRouter!");

  // 6. UI category grouping separates Local Model Servers, API Gateways, Direct API, and Local Subscription CLIs
  const groups = groupProvidersByCategory([
    { id: "anthropic_api", kind: "api_direct" as const },
    { id: "claude_code_cli", kind: "agent_cli" as const },
    { id: "ollama", kind: "local_model_server" as const },
    { id: "lm_studio", kind: "local_model_server" as const },
    { id: "litellm", kind: "api_gateway" as const },
    { id: "openrouter", kind: "api_gateway" as const },
  ]);
  assert.deepEqual(
    groups.map((g) => g.title),
    [
      "Local Model Servers",
      "API Gateways",
      "Direct API",
      "Local Subscription CLIs",
    ],
  );
  assert.deepEqual(
    groups[0].providers.map((p) => p.id),
    ["ollama", "lm_studio"],
  );
  assert.deepEqual(
    groups[1].providers.map((p) => p.id),
    ["litellm", "openrouter"],
  );

  clearProviderSmokeStates();
  console.log("Local model server and API gateway adapter tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
