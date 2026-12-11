import { getRuntimeProviderValue } from "@/lib/settings/runtime-config";
import { createAnthropicApiAdapter } from "@/lib/providers/adapters/anthropic-api";
import {
  createLiteLlmAdapter,
  createOpenRouterAdapter,
} from "@/lib/providers/adapters/api-gateways";
import { createClaudeCliAdapter } from "@/lib/providers/adapters/claude-cli";
import {
  createTier1CliAdapters,
  createTier2CliAdapters,
  createTier3CliAdapters,
} from "@/lib/providers/adapters/cli-adapter";
import {
  createLmStudioAdapter,
  createOllamaAdapter,
} from "@/lib/providers/adapters/local-model-servers";
import { createPanDevGatewayAdapter } from "@/lib/providers/adapters/pandev-gateway";
import {
  getCommandSourceLabel,
  sanitizeLoginLaunchResult,
  sanitizeProviderSummary,
  sanitizeSmokeTestResult,
} from "@/lib/providers/sanitize";
import { listProviderEvents } from "@/lib/providers/observability";
import {
  FALLBACK_ORDER_KEY,
  getProviderRoutingTags,
  parseFallbackOrder,
} from "@/lib/providers/routing";
import { getProviderSmokeTest } from "@/lib/providers/smoke-state";
import type {
  ActiveProviderSource,
  AiRuntimeProvider,
  LoginLaunchResult,
  ProviderDiscoveryOptions,
  ProviderSelection,
  PublicProviderRegistryResponse,
  PublicProviderSummary,
  SmokeTestResult,
} from "@/lib/providers/types";

interface ActiveProviderResolution {
  providerId: string;
  source: ActiveProviderSource;
}

export interface ProviderRegistry {
  listProviders(): AiRuntimeProvider[];
  getProvider(providerId: string): AiRuntimeProvider | null;
  hasProvider(providerId: string): boolean;
  resolveFallbackOrder(
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  ): string[];
  resolveActiveProviderId(
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  ): ActiveProviderResolution;
  getProviderSummary(
    providerId: string,
    options?: ProviderDiscoveryOptions & {
      env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    },
  ): Promise<PublicProviderSummary | null>;
  discoverAll(
    options?: ProviderDiscoveryOptions & {
      env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    },
  ): Promise<PublicProviderRegistryResponse>;
}

const DEFAULT_PROVIDER_ID = "anthropic_api";

export function createProviderRegistry(
  adapters: readonly AiRuntimeProvider[],
): ProviderRegistry {
  const map = new Map<string, AiRuntimeProvider>();
  const ordered: AiRuntimeProvider[] = [];

  for (const adapter of adapters) {
    const id = adapter.id.trim();
    if (!id) {
      throw new Error("Provider adapter id must be a non-empty string.");
    }
    if (map.has(id)) {
      throw new Error(`Duplicate provider adapter id: ${id}`);
    }
    map.set(id, adapter);
    ordered.push(adapter);
  }

  function hasProvider(providerId: string): boolean {
    return map.has(providerId);
  }

  function getProvider(providerId: string): AiRuntimeProvider | null {
    return map.get(providerId) ?? null;
  }

  function resolveActiveProviderId(
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  ): ActiveProviderResolution {
    const aiProvider = (
      env ? env.AI_PROVIDER : getRuntimeProviderValue("AI_PROVIDER")
    )?.trim();
    if (aiProvider && map.has(aiProvider)) {
      return { providerId: aiProvider, source: "ai_provider" };
    }

    const llmProvider = (
      env ? env.LLM_PROVIDER : getRuntimeProviderValue("LLM_PROVIDER")
    )?.trim();

    if (llmProvider === "claude_code_cli" && map.has("claude_code_cli")) {
      return { providerId: "claude_code_cli", source: "llm_provider" };
    }
    if (llmProvider === "anthropic_api" && map.has("anthropic_api")) {
      return { providerId: "anthropic_api", source: "llm_provider" };
    }

    const fallbackId = map.has(DEFAULT_PROVIDER_ID)
      ? DEFAULT_PROVIDER_ID
      : (ordered[0]?.id ?? DEFAULT_PROVIDER_ID);

    return { providerId: fallbackId, source: "default" };
  }

  function resolveFallbackOrder(
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  ): string[] {
    const raw = env
      ? env[FALLBACK_ORDER_KEY]
      : getRuntimeProviderValue(FALLBACK_ORDER_KEY);
    const { providerId: activeId } = resolveActiveProviderId(env);
    return parseFallbackOrder(raw).filter(
      (id) =>
        id !== activeId && typeof map.get(id)?.generate === "function",
    );
  }

  async function buildSummary(
    adapter: AiRuntimeProvider,
    activeProviderId: string,
    checkedAt: string,
    options?: ProviderDiscoveryOptions & {
      env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    },
  ): Promise<PublicProviderSummary> {
    const [discovery, status] = await Promise.all([
      adapter.discover({ forceRefresh: options?.forceRefresh }),
      adapter.getStatus({ forceRefresh: options?.forceRefresh }),
    ]);

    const rawSummary: PublicProviderSummary = {
      id: adapter.id,
      label: adapter.label,
      kind: adapter.kind,
      active: adapter.id === activeProviderId,
      installed: discovery.installed,
      status: status.status,
      authState: status.authState,
      smokeState: status.smokeState,
      supportsTest: typeof adapter.test === "function",
      supportsLogin: typeof adapter.openLogin === "function",
      canActivate: typeof adapter.generate === "function",
      commandSource: discovery.commandSource,
      commandSourceLabel: getCommandSourceLabel(
        discovery.commandSource,
        adapter.kind,
      ),
      commandDisplay: discovery.commandDisplay,
      versionDisplay: discovery.versionDisplay,
      message: status.message,
      suggestedFix: status.suggestedFix,
      warnings: discovery.warnings,
      capabilities: [...status.capabilities],
      routingTags: getProviderRoutingTags(adapter.id, adapter.kind),
      sanitizedDetails: status.sanitizedDetails,
      lastSmokeTest: getProviderSmokeTest(adapter.id),
      checkedAt,
    };

    return sanitizeProviderSummary(rawSummary, options?.env);
  }

  async function getProviderSummary(
    providerId: string,
    options?: ProviderDiscoveryOptions & {
      env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    },
  ): Promise<PublicProviderSummary | null> {
    const adapter = getProvider(providerId);
    if (!adapter) return null;

    const { providerId: activeProviderId } = resolveActiveProviderId(options?.env);
    const checkedAt = new Date().toISOString();
    return buildSummary(adapter, activeProviderId, checkedAt, options);
  }

  async function discoverAll(
    options?: ProviderDiscoveryOptions & {
      env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    },
  ): Promise<PublicProviderRegistryResponse> {
    const { providerId: activeProviderId, source: activeProviderSource } =
      resolveActiveProviderId(options?.env);
    const checkedAt = new Date().toISOString();

    const providers = await Promise.all(
      ordered.map((adapter) =>
        buildSummary(adapter, activeProviderId, checkedAt, options),
      ),
    );

    const installedCount = providers.filter((p) => p.installed).length;
    const missingCount = providers.length - installedCount;

    return {
      activeProviderId,
      activeProviderSource,
      providers,
      checkedAt,
      installedCount,
      missingCount,
      fallbackOrder: resolveFallbackOrder(options?.env),
      observability: listProviderEvents(),
    };
  }

  return {
    listProviders: () => [...ordered],
    getProvider,
    hasProvider,
    resolveFallbackOrder,
    resolveActiveProviderId,
    getProviderSummary,
    discoverAll,
  };
}

let defaultRegistry: ProviderRegistry | null = null;

export function getDefaultProviderRegistry(): ProviderRegistry {
  if (!defaultRegistry) {
    defaultRegistry = createProviderRegistry([
      createAnthropicApiAdapter(),
      createClaudeCliAdapter(),
      ...createTier1CliAdapters(),
      ...createTier2CliAdapters(),
      ...createTier3CliAdapters(),
      createOllamaAdapter(),
      createLmStudioAdapter(),
      createLiteLlmAdapter(),
      createOpenRouterAdapter(),
      createPanDevGatewayAdapter(),
    ]);
  }
  return defaultRegistry;
}

export async function discoverAllProviders(
  options?: ProviderDiscoveryOptions,
): Promise<PublicProviderRegistryResponse> {
  return getDefaultProviderRegistry().discoverAll(options);
}

export async function getRegisteredProviderStatus(
  providerId: string,
  options?: ProviderDiscoveryOptions,
): Promise<PublicProviderSummary | null> {
  return getDefaultProviderRegistry().getProviderSummary(providerId, options);
}

export async function runRegisteredProviderTest(
  providerId: string,
  selection?: ProviderSelection,
): Promise<SmokeTestResult | null> {
  const adapter = getDefaultProviderRegistry().getProvider(providerId);
  if (!adapter) return null;
  if (typeof adapter.test !== "function") {
    throw new Error(`Provider "${providerId}" does not support smoke tests.`);
  }
  const result = await adapter.test(selection);
  return sanitizeSmokeTestResult(result);
}

export async function launchRegisteredProviderLogin(
  providerId: string,
  selection?: ProviderSelection,
): Promise<LoginLaunchResult | null> {
  const adapter = getDefaultProviderRegistry().getProvider(providerId);
  if (!adapter) return null;
  if (typeof adapter.openLogin !== "function") {
    throw new Error(
      `Provider "${providerId}" does not support interactive CLI login.`,
    );
  }
  const result = await adapter.openLogin(selection);
  return sanitizeLoginLaunchResult(result);
}

export function resolveActiveRegisteredProvider(): {
  activeProviderId: string;
  source: ActiveProviderSource;
  adapter: AiRuntimeProvider;
} {
  const registry = getDefaultProviderRegistry();
  const { providerId, source } = registry.resolveActiveProviderId();
  const adapter =
    registry.getProvider(providerId) ??
    registry.getProvider(DEFAULT_PROVIDER_ID) ??
    registry.listProviders()[0];

  if (!adapter) {
    throw new Error("No AI providers are registered.");
  }

  return {
    activeProviderId: adapter.id,
    source,
    adapter,
  };
}
