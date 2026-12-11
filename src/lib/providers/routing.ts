import type {
  AiProviderKind,
  AiRuntimeProvider,
  ProviderRoutingCapability,
  ProviderRoutingTag,
} from "@/lib/providers/types";

export const FALLBACK_ORDER_KEY = "AI_PROVIDER_FALLBACK_ORDER";

const PROVIDER_ROUTING_TAGS: readonly ProviderRoutingTag[] = [
  "fast_answer",
  "code_edit",
  "local_only",
  "long_context",
  "cheapest_gateway",
];

export const ROUTING_CAPABILITIES: readonly ProviderRoutingCapability[] = [
  "default",
  ...PROVIDER_ROUTING_TAGS,
];

const ROUTING_CAPABILITY_LABELS: Record<ProviderRoutingCapability, string> = {
  default: "Default (active provider first)",
  fast_answer: "Fast answer",
  code_edit: "Code edit",
  local_only: "Local only",
  long_context: "Long context",
  cheapest_gateway: "Cheapest gateway",
};

export function routingCapabilityLabel(
  capability: ProviderRoutingCapability,
): string {
  return ROUTING_CAPABILITY_LABELS[capability];
}

export function isRoutingCapability(
  value: unknown,
): value is ProviderRoutingCapability {
  return (
    typeof value === "string" &&
    (ROUTING_CAPABILITIES as readonly string[]).includes(value)
  );
}

const ID_TAGS: Record<string, readonly ProviderRoutingTag[]> = {
  anthropic_api: ["fast_answer", "code_edit", "long_context"],
  claude_code_cli: ["code_edit", "long_context"],
  gemini_cli: ["code_edit", "long_context"],
  codex_cli: ["code_edit"],
  kiro_cli: ["code_edit"],
  copilot_cli: ["code_edit"],
  qwen_cli: ["code_edit"],
  opencode_cli: ["code_edit"],
  aider_cli: ["code_edit"],
  cursor_agent_cli: ["code_edit"],
  continue_cli: ["code_edit"],
  goose_cli: ["code_edit"],
  cline_cli: ["code_edit"],
  ollama: ["fast_answer", "local_only"],
  lm_studio: ["fast_answer", "local_only"],
  litellm: ["cheapest_gateway", "long_context"],
  openrouter: ["cheapest_gateway", "fast_answer", "long_context"],
  pandev_gateway: ["cheapest_gateway"],
};

/**
 * Routing tags for a provider. `local_only` is only ever granted to local
 * model servers; hosted API gateways and direct APIs can never carry it.
 */
export function getProviderRoutingTags(
  providerId: string,
  kind: AiProviderKind,
): ProviderRoutingTag[] {
  const known = ID_TAGS[providerId] ?? [];
  const tags = known.filter(
    (tag) => tag !== "local_only" || kind === "local_model_server",
  );
  if (tags.length === 0 && kind === "agent_cli") return ["code_edit"];
  return [...tags];
}

export interface RoutingProviderView {
  id: string;
  kind: AiProviderKind;
  routingTags: readonly ProviderRoutingTag[];
  canActivate: boolean;
}

function isEligibleForCapability(
  provider: RoutingProviderView,
  capability: ProviderRoutingCapability,
): boolean {
  if (!provider.canActivate) return false;
  if (capability === "default") return true;
  if (capability === "local_only") {
    return (
      provider.kind === "local_model_server" &&
      provider.routingTags.includes("local_only")
    );
  }
  return provider.routingTags.includes(capability);
}

/** Parse a comma separated allowlist value into trimmed, de-duplicated ids. */
export function parseFallbackOrder(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export type FallbackOrderValidation =
  | { ok: true; order: string[] }
  | { ok: false; reason: string; status: 400 | 404 };

/** Validate and de-duplicate a requested fallback order against a registry. */
export function validateFallbackOrder(
  requested: readonly unknown[],
  registry: {
    getProvider(id: string): Pick<AiRuntimeProvider, "generate"> | null;
  },
  primaryProviderId?: string,
): FallbackOrderValidation {
  if (requested.length > 32) {
    return { ok: false, reason: "Too many fallback providers.", status: 400 };
  }
  const order: string[] = [];
  for (const entry of requested) {
    if (typeof entry !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(entry)) {
      return {
        ok: false,
        reason: "Fallback provider ids must be registry id strings.",
        status: 400,
      };
    }
    const adapter = registry.getProvider(entry);
    if (!adapter) {
      return { ok: false, reason: "Unknown fallback provider.", status: 404 };
    }
    if (typeof adapter.generate !== "function") {
      return {
        ok: false,
        reason: "Fallback provider is not eligible for chat routing.",
        status: 400,
      };
    }
    if (entry === primaryProviderId || order.includes(entry)) continue;
    order.push(entry);
  }
  return { ok: true, order };
}

/**
 * Resolve ordered candidate provider ids for a capability.
 * The primary provider leads (when eligible), then the configured fallback
 * order, then (for capability profiles only) any other eligible provider in
 * registry order. `local_only` never yields anything but local model servers.
 */
export function resolveRoutingCandidates(input: {
  providers: readonly RoutingProviderView[];
  capability: ProviderRoutingCapability;
  primaryId: string;
  fallbackOrder: readonly string[];
}): string[] {
  const { providers, capability, primaryId, fallbackOrder } = input;
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const result: string[] = [];

  const push = (id: string) => {
    const provider = byId.get(id);
    if (
      provider &&
      !result.includes(id) &&
      isEligibleForCapability(provider, capability)
    ) {
      result.push(id);
    }
  };

  push(primaryId);
  for (const id of fallbackOrder) push(id);
  if (capability !== "default") {
    for (const provider of providers) push(provider.id);
  }
  return result;
}

const RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  "provider_missing",
  "provider_not_enabled",
  "auth_missing",
  "auth_blocked_by_policy",
  "timeout",
  "invalid_output",
  "execution_failed",
]);

export function isRetryableProviderError(code: string): boolean {
  return RETRYABLE_ERROR_CODES.has(code);
}
