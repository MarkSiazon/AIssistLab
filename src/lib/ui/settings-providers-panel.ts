import type {
  AiProviderKind,
  ProviderAuthState,
  ProviderCapability,
  ProviderSmokeState,
  ProviderStatusValue,
} from "@/lib/providers/types";

export type ProviderStatusTone = "ok" | "warn" | "error" | "neutral";

export interface ProviderCategoryGroup<T extends { kind: AiProviderKind }> {
  id: string;
  kind: AiProviderKind;
  title: string;
  description: string;
  providers: T[];
}

const PROVIDER_CATEGORY_ORDER: readonly {
  id: string;
  kind: AiProviderKind;
  title: string;
  description: string;
}[] = [
  {
    id: "local-model-servers",
    kind: "local_model_server",
    title: "Local Model Servers",
    description:
      "Loopback HTTP model servers running on this machine (no hosted API key required).",
  },
  {
    id: "api-gateways",
    kind: "api_gateway",
    title: "API Gateways",
    description:
      "OpenAI-compatible proxy and hosted routing gateways (keys stay server-side).",
  },
  {
    id: "direct-apis",
    kind: "api_direct",
    title: "Direct API",
    description: "Direct vendor API access using a server-side API key.",
  },
  {
    id: "local-subscription-clis",
    kind: "agent_cli",
    title: "Local Subscription CLIs",
    description:
      "Local terminal-native AI CLIs using your local subscription, API keys, or CLI auth (localhost only).",
  },
];

export function groupProvidersByCategory<T extends { kind: AiProviderKind }>(
  providers: readonly T[],
): ProviderCategoryGroup<T>[] {
  const groups: ProviderCategoryGroup<T>[] = [];
  for (const spec of PROVIDER_CATEGORY_ORDER) {
    const items = providers.filter((provider) => provider.kind === spec.kind);
    if (items.length > 0) {
      groups.push({
        id: spec.id,
        kind: spec.kind,
        title: spec.title,
        description: spec.description,
        providers: items,
      });
    }
  }
  return groups;
}

export function providerKindLabel(kind: AiProviderKind): string {
  switch (kind) {
    case "agent_cli":
      return "CLI";
    case "local_model_server":
      return "Local server";
    case "api_gateway":
      return "API gateway";
    case "api_direct":
      return "Direct API";
  }
}

export function providerInstallLabel(installed: boolean): string {
  return installed ? "Installed" : "Not found";
}

export function providerAuthLabel(authState: ProviderAuthState): string {
  switch (authState) {
    case "signed_in":
      return "Signed in";
    case "not_signed_in":
      return "Not signed in";
    case "needs_key":
      return "Needs key";
    case "not_checked":
      return "Not checked";
    case "unknown":
    default:
      return "Unknown";
  }
}

export function providerSmokeLabel(smokeState: ProviderSmokeState): string {
  switch (smokeState) {
    case "passed":
      return "Passed";
    case "failed":
      return "Failed";
    case "stale":
      return "Stale";
    case "not_run":
    default:
      return "Not run";
  }
}

export function providerStatusLabel(status: ProviderStatusValue): string {
  switch (status) {
    case "ready":
      return "Ready";
    case "installed":
      return "Installed";
    case "missing":
      return "Not installed";
    case "needs_auth":
      return "Needs setup";
    case "blocked":
      return "Local-only";
    case "failed":
      return "Failed";
    case "unknown":
    default:
      return "Unknown";
  }
}

export function providerStatusTone(status: ProviderStatusValue): ProviderStatusTone {
  switch (status) {
    case "ready":
      return "ok";
    case "installed":
      return "ok";
    case "needs_auth":
    case "blocked":
      return "warn";
    case "failed":
      return "error";
    case "missing":
    case "unknown":
    default:
      return "neutral";
  }
}

export function providerCapabilityLabel(capability: ProviderCapability): string {
  switch (capability) {
    case "headless_text":
      return "Headless text";
    case "streaming":
      return "Streaming";
    case "json_output":
      return "JSON output";
    case "local_only":
      return "Local-only";
    case "subscription_auth":
      return "Subscription auth";
    case "api_key_auth":
      return "API key auth";
    case "model_server":
      return "Model server";
    case "file_tools":
      return "File tools";
    case "shell_tools":
      return "Shell tools";
  }
}

export function formatRelativeCheckedTime(
  checkedAt: string,
  nowMs: number = Date.now(),
): string {
  const parsed = Date.parse(checkedAt);
  if (!Number.isFinite(parsed)) return "Recently";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 10) return "Just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}
