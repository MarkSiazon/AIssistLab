import assert from "node:assert/strict";
import { createRoutingRouteHandlers } from "@/app/api/settings/providers/routing/handlers";
import { createProviderRegistry } from "@/lib/providers";
import {
  MAX_PROVIDER_EVENTS,
  clearProviderEvents,
  listProviderEvents,
  recordProviderEvent,
} from "@/lib/providers/observability";
import {
  getProviderRoutingTags,
  parseFallbackOrder,
  resolveRoutingCandidates,
  validateFallbackOrder,
} from "@/lib/providers/routing";
import type {
  AiProviderKind,
  AiRuntimeProvider,
  GenerateEvent,
} from "@/lib/providers/types";
import { generateStream } from "@/lib/rag/generator";
import { buildSetupDoctorReport } from "@/lib/settings/doctor";
import type { SetupDoctorInput } from "@/lib/settings/doctor-model";
import { clearRuntimeProviderSettings } from "@/lib/settings/runtime-config";
import { jsonRequest, nonLocalRequest } from "@/lib/test-utils/request";

function fakeProvider(
  id: string,
  kind: AiProviderKind,
  events: GenerateEvent[] | null,
  throws = false,
): AiRuntimeProvider {
  return {
    id,
    label: id,
    kind,
    capabilities: [],
    discover: async () => ({
      providerId: id,
      installed: true,
      commandSource: "server",
      warnings: [],
    }),
    getStatus: async () => ({
      providerId: id,
      status: "ready",
      authState: "signed_in",
      smokeState: "not_run",
      message: "ok",
      capabilities: [],
    }),
    sanitize: (value) => ({ safe: true, value }),
    ...(events
      ? {
          async *generate() {
            if (throws) throw new Error("secret-token-123 exploded");
            for (const event of events) yield event;
          },
        }
      : {}),
  };
}

async function collect(stream: AsyncGenerator<string>): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

async function main() {  clearRuntimeProviderSettings();
  // Tags: local_only is never granted to hosted gateways or direct APIs.
  assert.ok(getProviderRoutingTags("ollama", "local_model_server").includes("local_only"));
  assert.ok(!getProviderRoutingTags("openrouter", "api_gateway").includes("local_only"));
  assert.ok(!getProviderRoutingTags("litellm", "api_gateway").includes("local_only"));
  assert.ok(!getProviderRoutingTags("ollama", "api_gateway").includes("local_only"));

  const views = [
    { id: "anthropic_api", kind: "api_direct" as const, routingTags: getProviderRoutingTags("anthropic_api", "api_direct"), canActivate: true },
    { id: "openrouter", kind: "api_gateway" as const, routingTags: getProviderRoutingTags("openrouter", "api_gateway"), canActivate: true },
    { id: "ollama", kind: "local_model_server" as const, routingTags: getProviderRoutingTags("ollama", "local_model_server"), canActivate: true },
    { id: "lm_studio", kind: "local_model_server" as const, routingTags: getProviderRoutingTags("lm_studio", "local_model_server"), canActivate: true },
    { id: "litellm", kind: "api_gateway" as const, routingTags: getProviderRoutingTags("litellm", "api_gateway"), canActivate: false },
  ];

  assert.deepEqual(
    resolveRoutingCandidates({ providers: views, capability: "default", primaryId: "anthropic_api", fallbackOrder: ["ollama", "bogus", "ollama", "litellm"] }),
    ["anthropic_api", "ollama"],
  );
  const localOnly = resolveRoutingCandidates({ providers: views, capability: "local_only", primaryId: "openrouter", fallbackOrder: ["openrouter", "anthropic_api"] });
  assert.deepEqual(localOnly, ["ollama", "lm_studio"]);
  assert.deepEqual(
    resolveRoutingCandidates({ providers: views, capability: "cheapest_gateway", primaryId: "anthropic_api", fallbackOrder: [] }),
    ["openrouter"],
  );
  assert.deepEqual(parseFallbackOrder(" a, b ,a,,c"), ["a", "b", "c"]);

  // Observability: bounded and sanitized.
  clearProviderEvents();
  for (let i = 0; i < MAX_PROVIDER_EVENTS + 10; i += 1) {
    recordProviderEvent({ providerId: "ollama", status: "success", latencyMs: i, smokeTestState: "passed", capability: "default" });
  }
  assert.equal(listProviderEvents().length, MAX_PROVIDER_EVENTS);
  clearProviderEvents();
  recordProviderEvent({
    providerId: "sk-ant-secret key with spaces",
    status: "bogus" as never,
    latencyMs: 12_000,
    errorCategory: "raw prompt text" as never,
    smokeTestState: "weird" as never,
    capability: "nope" as never,
  });
  const [event] = listProviderEvents();
  assert.deepEqual(Object.keys(event).sort(), ["capability", "errorCategory", "latencyBucket", "providerId", "smokeTestState", "status", "timestamp"]);
  assert.equal(event.providerId, "unknown");
  assert.equal(event.status, "error");
  assert.equal(event.latencyBucket, "over_10s");
  assert.equal(event.errorCategory, null);
  assert.equal(event.smokeTestState, "not_run");
  assert.equal(event.capability, "default");

  // Generator: executes fallback order on retryable failure.
  clearProviderEvents();
  const prevAi = process.env.AI_PROVIDER;
  const prevFallback = process.env.AI_PROVIDER_FALLBACK_ORDER;
  const registry = createProviderRegistry([
    fakeProvider("anthropic_api", "api_direct", [{ type: "error", code: "auth_missing", message: "no key sk-secret" }]),
    fakeProvider("openrouter", "api_gateway", [{ type: "text", text: "from gateway" }]),
    fakeProvider("ollama", "local_model_server", [{ type: "text", text: "from local" }]),
    fakeProvider("gemini_cli", "agent_cli", [{ type: "text", text: "from cli" }]),
  ]);
  const withEnv = async (fn: () => Promise<void>) => {
    process.env.AI_PROVIDER = "anthropic_api";
    process.env.AI_PROVIDER_FALLBACK_ORDER = "gemini_cli,openrouter,ollama";
    try {
      await fn();
    } finally {
      if (prevAi === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = prevAi;
      if (prevFallback === undefined) delete process.env.AI_PROVIDER_FALLBACK_ORDER;
      else process.env.AI_PROVIDER_FALLBACK_ORDER = prevFallback;
    }
  };

  await withEnv(async () => {
    assert.deepEqual(registry.resolveFallbackOrder(), ["gemini_cli", "openrouter", "ollama"]);
    assert.equal(
      await collect(generateStream("q", [], { registry, allowAgentCli: false })),
      "from gateway",
    );
    assert.equal(
      await collect(generateStream("q", [], { registry, allowAgentCli: true })),
      "from cli",
    );
    // local_only never reaches hosted gateways.
    assert.equal(
      await collect(generateStream("q", [], { registry, capability: "local_only" })),
      "from local",
    );
    const events = listProviderEvents();
    assert.ok(events.some((e) => e.providerId === "anthropic_api" && e.status === "fallback" && e.errorCategory === "auth"));
    assert.ok(!JSON.stringify(events).includes("sk-secret"));
    assert.ok(!events.some((e) => e.capability === "local_only" && e.providerId === "openrouter"));
  });

  // Non-retryable errors and mid-stream failures do not fall back.
  await withEnv(async () => {
    const strict = createProviderRegistry([
      fakeProvider("anthropic_api", "api_direct", [{ type: "error", code: "permission_required", message: "needs permission" }]),
      fakeProvider("openrouter", "api_gateway", [{ type: "text", text: "from gateway" }]),
    ]);
    await assert.rejects(collect(generateStream("q", [], { registry: strict })), /needs permission/);
    const partial = createProviderRegistry([
      fakeProvider("anthropic_api", "api_direct", [{ type: "text", text: "part" }, { type: "error", code: "timeout", message: "slow" }]),
      fakeProvider("openrouter", "api_gateway", [{ type: "text", text: "from gateway" }]),
    ]);
    await assert.rejects(collect(generateStream("q", [], { registry: partial })), /slow/);
    const thrown = createProviderRegistry([
      fakeProvider("anthropic_api", "api_direct", [], true),
      fakeProvider("openrouter", "api_gateway", [{ type: "text", text: "from gateway" }]),
    ]);
    assert.equal(await collect(generateStream("q", [], { registry: thrown })), "from gateway");
  });

  // Only local-only candidates exist: nothing eligible -> clear error.
  await withEnv(async () => {
    const hostedOnly = createProviderRegistry([
      fakeProvider("anthropic_api", "api_direct", [{ type: "text", text: "x" }]),
      fakeProvider("openrouter", "api_gateway", [{ type: "text", text: "y" }]),
    ]);
    await assert.rejects(
      collect(generateStream("q", [], { registry: hostedOnly, capability: "local_only" })),
      /No eligible provider/,
    );
  });

  // Validation + route.
  assert.equal(validateFallbackOrder(["nope"], registry).ok, false);
  assert.equal(validateFallbackOrder([42], registry).ok, false);
  const valid = validateFallbackOrder(["ollama", "ollama", "anthropic_api", "openrouter"], registry, "anthropic_api");
  assert.deepEqual(valid.ok && valid.order, ["ollama", "openrouter"]);

  let saved = "";
  let applied: Record<string, string> | null = null;
  const route = createRoutingRouteHandlers({
    registry,
    readEnvFile: async () => ({ parsed: { AI_PROVIDER: "anthropic_api" }, raw: "", exists: true }) as never,
    writeEnvFile: async (content: string) => {
      saved = content;
    },
    applyRuntimeProviderSettings: ((vars: Record<string, string>) => {
      applied = vars;
      return {} as never;
    }) as never,
  });
  assert.equal((await route.POST(nonLocalRequest("/api/settings/providers/routing", { method: "POST" }))).status, 403);
  assert.equal((await route.POST(jsonRequest("/api/settings/providers/routing", { fallbackOrder: "ollama" }))).status, 400);
  assert.equal((await route.POST(jsonRequest("/api/settings/providers/routing", { fallbackOrder: ["ghost"] }))).status, 404);
  assert.equal(saved, "");
  const okRes = await route.POST(jsonRequest("/api/settings/providers/routing", { fallbackOrder: ["openrouter", "ollama", "openrouter"] }));
  assert.equal(okRes.status, 200);
  assert.deepEqual(((await okRes.json()) as { fallbackOrder: string[] }).fallbackOrder, ["openrouter", "ollama"]);
  assert.match(saved, /AI_PROVIDER_FALLBACK_ORDER=openrouter,ollama/);
  assert.equal((applied as Record<string, string> | null)?.AI_PROVIDER_FALLBACK_ORDER, "openrouter,ollama");
  const clearRes = await route.POST(jsonRequest("/api/settings/providers/routing", { fallbackOrder: [] }));
  assert.equal(clearRes.status, 200);
  assert.doesNotMatch(saved, /AI_PROVIDER_FALLBACK_ORDER/);

  // Setup Doctor fallback recommendations are advisory.
  const summary = (id: string, over: Record<string, unknown> = {}) => ({
    id, label: id, kind: "api_gateway", active: false, installed: true, status: "ready", authState: "signed_in", smokeState: "passed",
    supportsTest: true, supportsLogin: false, canActivate: true, commandSource: "server", commandSourceLabel: "x", message: "ok", warnings: [],
    capabilities: [], routingTags: [], checkedAt: "2026-12-01T00:00:00.000Z", ...over,
  });
  const makeInput = (providers: unknown[], fallbackOrder: string[], activeProviderId = "anthropic_api"): SetupDoctorInput =>
    ({
      env: { WORKSPACE_ROOT: "C:\\w", SKILLS_DIR: "skills", LLM_PROVIDER: "anthropic_api", ANTHROPIC_API_KEY: "sk-ant-valid-test-key", ENABLE_LOCAL_CLAUDE_CLI: "false" },
      paths: { workspaceRoot: { exists: true, isDirectory: true }, skillsDir: { exists: true, isDirectory: true } },
      index: { status: "ready", builtAt: "2026-12-01T00:00:00.000Z", skillCount: 1, chunkCount: 1, staleReason: null, error: null },
      claude: { provider: "anthropic_api", enabled: false, installed: true, auth: { checked: true, loggedIn: true, method: null, error: null }, lastCliSmokeTest: null, profiles: [], selectedProfile: null },
      providerRegistry: { activeProviderId, activeProviderSource: "ai_provider", providers, checkedAt: "2026-12-01T00:00:00.000Z", installedCount: providers.length, missingCount: 0, fallbackOrder, observability: [] },
    }) as unknown as SetupDoctorInput;
  const findRec = (input: SetupDoctorInput) =>
    buildSetupDoctorReport(input).checks.find((c) => c.id === "provider-fallback-recommendation");

  const degradedRec = findRec(makeInput([summary("anthropic_api", { active: true, kind: "api_direct", smokeState: "failed" }), summary("openrouter")], []));
  assert.equal(degradedRec?.status, "warn");
  assert.match(degradedRec?.message ?? "", /openrouter is ready/);
  assert.match(degradedRec?.suggestedFix ?? "", /never switched automatically/);
  const unverifiedRec = findRec(makeInput([summary("anthropic_api", { active: true, kind: "api_direct", smokeState: "not_run" }), summary("ollama")], []));
  assert.equal(unverifiedRec?.status, "ok");
  assert.match(unverifiedRec?.message ?? "", /ollama is ready/);
  assert.equal(findRec(makeInput([summary("anthropic_api", { active: true, kind: "api_direct" }), summary("openrouter", { smokeState: "failed" })], [])), undefined);
  const noneReady = findRec(makeInput([summary("anthropic_api", { active: true, kind: "api_direct", smokeState: "failed" })], []));
  assert.equal(noneReady?.status, "warn");
  const configuredReport = buildSetupDoctorReport(makeInput([summary("anthropic_api", { active: true, kind: "api_direct" }), summary("openrouter")], ["openrouter"]));
  assert.equal(configuredReport.checks.some((c) => c.id === "provider-fallback-recommendation"), false);
  assert.equal(configuredReport.checks.find((c) => c.id === "provider-fallback-order")?.status, "ok");

  console.log("Routing, fallback, observability, and doctor tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
