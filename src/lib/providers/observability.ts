import { ROUTING_CAPABILITIES } from "@/lib/providers/routing";
import type {
  ProviderEventErrorCategory,
  ProviderEventStatus,
  ProviderLatencyBucket,
  ProviderObservabilityEvent,
  ProviderRoutingCapability,
  ProviderSmokeState,
} from "@/lib/providers/types";

export const MAX_PROVIDER_EVENTS = 50;

const STATUSES: readonly ProviderEventStatus[] = [
  "success",
  "error",
  "fallback",
];
const ERROR_CATEGORIES: readonly ProviderEventErrorCategory[] = [
  "unavailable",
  "auth",
  "policy",
  "timeout",
  "invalid_output",
  "execution",
  "unknown",
];
const SMOKE_STATES: readonly ProviderSmokeState[] = [
  "passed",
  "failed",
  "not_run",
  "stale",
];

const globalEvents = globalThis as typeof globalThis & {
  __PROVIDER_OBSERVABILITY_EVENTS?: ProviderObservabilityEvent[];
};

function buffer(): ProviderObservabilityEvent[] {
  if (!globalEvents.__PROVIDER_OBSERVABILITY_EVENTS) {
    globalEvents.__PROVIDER_OBSERVABILITY_EVENTS = [];
  }
  return globalEvents.__PROVIDER_OBSERVABILITY_EVENTS;
}

function bucketLatency(ms: number): ProviderLatencyBucket {
  if (!Number.isFinite(ms) || ms < 500) return "under_500ms";
  if (ms < 2_000) return "under_2s";
  if (ms < 10_000) return "under_10s";
  return "over_10s";
}

/** Map a provider error code to a fixed category; raw text is never kept. */
export function categorizeProviderError(
  code: string | undefined,
): ProviderEventErrorCategory {
  switch (code) {
    case "provider_missing":
    case "provider_not_enabled":
      return "unavailable";
    case "auth_missing":
      return "auth";
    case "auth_blocked_by_policy":
    case "permission_required":
    case "local_only_required":
    case "production_rejected":
      return "policy";
    case "timeout":
      return "timeout";
    case "invalid_output":
      return "invalid_output";
    case "execution_failed":
      return "execution";
    default:
      return "unknown";
  }
}

export interface ProviderEventInput {
  providerId: string;
  status: ProviderEventStatus;
  latencyMs: number;
  errorCategory?: ProviderEventErrorCategory | null;
  smokeTestState: ProviderSmokeState;
  capability: ProviderRoutingCapability;
}

/**
 * Record one sanitized event. Every field is coerced onto a fixed vocabulary,
 * so prompts, responses, keys, and raw error text can never enter the buffer.
 */
export function recordProviderEvent(input: ProviderEventInput): void {
  const events = buffer();
  events.push({
    providerId: /^[A-Za-z0-9_-]{1,64}$/.test(input.providerId)
      ? input.providerId
      : "unknown",
    status: STATUSES.includes(input.status) ? input.status : "error",
    latencyBucket: bucketLatency(input.latencyMs),
    errorCategory:
      input.errorCategory && ERROR_CATEGORIES.includes(input.errorCategory)
        ? input.errorCategory
        : null,
    smokeTestState: SMOKE_STATES.includes(input.smokeTestState)
      ? input.smokeTestState
      : "not_run",
    capability: ROUTING_CAPABILITIES.includes(input.capability)
      ? input.capability
      : "default",
    timestamp: new Date().toISOString(),
  });
  if (events.length > MAX_PROVIDER_EVENTS) {
    events.splice(0, events.length - MAX_PROVIDER_EVENTS);
  }
}

/** Newest first copy of the bounded buffer. */
export function listProviderEvents(): ProviderObservabilityEvent[] {
  return buffer()
    .map((event) => ({ ...event }))
    .reverse();
}

export function clearProviderEvents(): void {
  globalEvents.__PROVIDER_OBSERVABILITY_EVENTS = [];
}
