import { SearchResult } from "@/types/skill";
import { getDefaultProviderRegistry } from "@/lib/providers";
import type { ProviderRegistry } from "@/lib/providers/registry";
import {
  categorizeProviderError,
  recordProviderEvent,
} from "@/lib/providers/observability";
import {
  getProviderRoutingTags,
  isRetryableProviderError,
  resolveRoutingCandidates,
  routingCapabilityLabel,
} from "@/lib/providers/routing";
import { getProviderSmokeTest } from "@/lib/providers/smoke-state";
import type {
  AiRuntimeProvider,
  ProviderEventErrorCategory,
  ProviderRoutingCapability,
  ProviderSmokeState,
} from "@/lib/providers/types";

function buildSystemPrompt(results: SearchResult[]): string {
  if (results.length === 0) {
    return `You are an expert assistant for a Claude Code skill development workspace.
Skills are markdown prompt files stored in .claude/skills/ that automate tasks when invoked as /skill-name slash commands in Claude Code sessions.
No relevant skills were found for this query. Answer based on general Claude Code knowledge, or ask the user to clarify.`;
  }

  const contextBlocks = results
    .map(
      (r) =>
        `--- Source: ${r.chunk.skillName}.md (${r.chunk.sourceLines}, relevance: ${r.score.toFixed(2)}) ---\n${r.chunk.text}`,
    )
    .join("\n\n");

  return `You are an expert assistant for a Claude Code skill development workspace.
Skills are markdown prompt files stored in .claude/skills/ that automate tasks when invoked as /skill-name slash commands in Claude Code sessions.

Answer the user's question using the retrieved skill documentation below. Always cite which skill file your answer comes from (e.g., "from pr-description.md"). If the answer is not in the provided context, say so clearly and offer general guidance.

## Retrieved Context

${contextBlocks}`;
}

export interface GenerateStreamOptions {
  capability?: ProviderRoutingCapability;
  /** Whether local agent CLI providers may be used (loopback requests only). */
  allowAgentCli?: boolean;
  /** Registry override (tests); defaults to the shared provider registry. */
  registry?: ProviderRegistry;
}

function currentSmokeState(providerId: string): ProviderSmokeState {
  const last = getProviderSmokeTest(providerId);
  if (!last) return "not_run";
  return last.ok ? "passed" : "failed";
}

function resolveCandidates(
  registry: ProviderRegistry,
  capability: ProviderRoutingCapability,
  allowAgentCli: boolean,
): { adapters: AiRuntimeProvider[]; primary: AiRuntimeProvider } {
  const { providerId: activeProviderId } = registry.resolveActiveProviderId();
  const primary =
    registry.getProvider(activeProviderId) ?? registry.listProviders()[0];
  if (!primary) throw new Error("No AI providers are registered.");
  const providers = registry.listProviders().map((adapter) => ({
    id: adapter.id,
    kind: adapter.kind,
    routingTags: getProviderRoutingTags(adapter.id, adapter.kind),
    canActivate: typeof adapter.generate === "function",
  }));
  const ids = resolveRoutingCandidates({
    providers,
    capability,
    primaryId: activeProviderId,
    fallbackOrder: registry.resolveFallbackOrder(),
  });
  const adapters: AiRuntimeProvider[] = [];
  for (const id of ids) {
    const adapter = registry.getProvider(id);
    if (!adapter) continue;
    if (adapter.kind === "agent_cli" && !allowAgentCli) continue;
    adapters.push(adapter);
  }
  return { adapters, primary };
}

export async function* generateStream(
  query: string,
  results: SearchResult[],
  options: GenerateStreamOptions = {},
): AsyncGenerator<string> {
  const capability = options.capability ?? "default";
  const systemPrompt = buildSystemPrompt(results);
  const { adapters, primary } = resolveCandidates(
    options.registry ?? getDefaultProviderRegistry(),
    capability,
    options.allowAgentCli ?? true,
  );

  if (adapters.length === 0) {
    if (capability !== "default") {
      throw new Error(
        `No eligible provider is available for ${routingCapabilityLabel(capability)} routing.`,
      );
    }
    throw new Error(
      `Active provider "${primary.label}" does not support chat generation yet.`,
    );
  }

  const citations = results.map((r) => ({
    source: r.chunk.skillName,
    section: r.chunk.sourceLines,
    score: r.score,
  }));

  for (let index = 0; index < adapters.length; index += 1) {
    const adapter = adapters[index];
    const hasNext = index < adapters.length - 1;
    const startedAt = Date.now();
    const smokeTestState = currentSmokeState(adapter.id);
    let emitted = false;
    let failure: { message: string; category: ProviderEventErrorCategory } | null =
      null;
    let retryable = true;

    try {
      for await (const event of adapter.generate!({
        prompt: query,
        context: systemPrompt,
        citations,
        timeoutMs: 90_000,
      })) {
        if (event.type === "text" && event.text) {
          emitted = true;
          yield event.text;
        } else if (event.type === "error") {
          retryable = isRetryableProviderError(event.code);
          failure = {
            message: event.message,
            category: categorizeProviderError(event.code),
          };
          break;
        }
      }
    } catch (err) {
      failure = {
        message: err instanceof Error ? err.message : "Unknown error",
        category: "unknown",
      };
    }

    const latencyMs = Date.now() - startedAt;
    if (!failure) {
      recordProviderEvent({
        providerId: adapter.id,
        status: "success",
        latencyMs,
        smokeTestState,
        capability,
      });
      return;
    }

    const willFallback = hasNext && retryable && !emitted;
    recordProviderEvent({
      providerId: adapter.id,
      status: willFallback ? "fallback" : "error",
      latencyMs,
      errorCategory: failure.category,
      smokeTestState,
      capability,
    });
    if (!willFallback) throw new Error(failure.message);
  }
}