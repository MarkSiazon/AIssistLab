import type { LlmProvider } from "@/lib/rag/llm-types";
import {
  createDoctorCheck as check,
  isPlaceholderApiKey,
  type SetupDoctorCheck,
  type SetupDoctorInput,
} from "@/lib/settings/doctor-model";

export function buildProviderChecks({
  input,
  provider,
  localCliEnabled,
}: {
  input: SetupDoctorInput;
  provider: LlmProvider;
  localCliEnabled: boolean;
}): SetupDoctorCheck[] {
  const checks: SetupDoctorCheck[] = [];
  const activeRegistryId = input.providerRegistry?.activeProviderId;
  const effectiveProvider = activeRegistryId ?? provider;

  if (effectiveProvider === "anthropic_api") {
    checks.push(
      isPlaceholderApiKey(input.env.ANTHROPIC_API_KEY)
        ? check(
            "anthropic-api-key",
            "provider",
            "Anthropic API provider",
            "error",
            "LLM_PROVIDER is anthropic_api but ANTHROPIC_API_KEY is not configured.",
            ["LLM_PROVIDER", "ANTHROPIC_API_KEY"],
            "Add a valid ANTHROPIC_API_KEY, or switch LLM_PROVIDER to claude_code_cli for local CLI mode.",
          )
        : check(
            "anthropic-api-key",
            "provider",
            "Anthropic API provider",
            "ok",
            "API-key provider is selected and an API key is configured.",
            ["LLM_PROVIDER", "ANTHROPIC_API_KEY"],
          ),
    );
  } else if (effectiveProvider === "claude_code_cli") {
    checks.push(
      localCliEnabled
        ? check(
            "cli-mode-enabled",
            "provider",
            "Claude CLI provider",
            "ok",
            "Local Claude CLI provider is selected and enabled.",
            ["LLM_PROVIDER", "ENABLE_LOCAL_CLAUDE_CLI"],
          )
        : check(
            "cli-mode-enabled",
            "provider",
            "Claude CLI provider",
            "error",
            "LLM_PROVIDER is claude_code_cli but local CLI calls are disabled.",
            ["LLM_PROVIDER", "ENABLE_LOCAL_CLAUDE_CLI"],
            "Set ENABLE_LOCAL_CLAUDE_CLI=true, then restart the dev server.",
          ),
    );
  }

  if (effectiveProvider === "anthropic_api" && localCliEnabled) {
    checks.push(
      check(
        "unused-cli-enabled",
        "provider",
        "Unused CLI enable flag",
        "warn",
        "ENABLE_LOCAL_CLAUDE_CLI is true, but LLM_PROVIDER is anthropic_api.",
        ["LLM_PROVIDER", "ENABLE_LOCAL_CLAUDE_CLI"],
        "Set ENABLE_LOCAL_CLAUDE_CLI=false unless you are switching to LLM_PROVIDER=claude_code_cli.",
      ),
    );
  }

  if (input.providerRegistry) {
    const registry = input.providerRegistry;
    const activeEntry = registry.providers.find(
      (entry) => entry.id === registry.activeProviderId,
    );
    const totalCount = registry.providers.length;
    const installedCount = registry.installedCount;

    if (!activeEntry) {
      checks.push(
        check(
          "provider-registry-readiness",
          "provider",
          "Provider registry",
          "error",
          `Active provider "${registry.activeProviderId}" is not registered in the provider registry (${installedCount} of ${totalCount} providers detected locally).`,
          ["LLM_PROVIDER", "AI_PROVIDER"],
          "Select a supported provider in Settings.",
        ),
      );
    } else if (
      activeEntry.status === "missing" ||
      activeEntry.status === "blocked" ||
      activeEntry.status === "failed" ||
      activeEntry.status === "needs_auth"
    ) {
      checks.push(
        check(
          "provider-registry-readiness",
          "provider",
          "Provider registry",
          "warn",
          `Active provider ${activeEntry.label} is ${activeEntry.status}. ${installedCount} of ${totalCount} registered providers detected locally.`,
          ["LLM_PROVIDER", "AI_PROVIDER"],
          activeEntry.suggestedFix ??
            "Configure the active provider or review detected providers in Settings.",
        ),
      );
    } else {
      checks.push(
        check(
          "provider-registry-readiness",
          "provider",
          "Provider registry",
          "ok",
          `Active provider: ${activeEntry.label} (${activeEntry.commandSourceLabel}). ${installedCount} of ${totalCount} registered providers detected locally.`,
          ["LLM_PROVIDER", "AI_PROVIDER"],
        ),
      );
    }

    // Active provider mismatch check (saved AI_PROVIDER vs active runtime provider)
    const configuredAiProvider = input.env.AI_PROVIDER?.trim();
    if (
      configuredAiProvider &&
      configuredAiProvider !== registry.activeProviderId
    ) {
      checks.push(
        check(
          "provider-active-mismatch",
          "provider",
          "Active provider mismatch",
          "warn",
          `Saved AI_PROVIDER (${configuredAiProvider}) differs from the active runtime provider (${registry.activeProviderId}).`,
          ["AI_PROVIDER", "LLM_PROVIDER"],
          "Use Set Active in AI Providers or save Settings to synchronize the active provider.",
        ),
      );
    }

    // Active provider smoke-test state check
    if (activeEntry) {
      if (activeEntry.smokeState === "passed") {
        checks.push(
          check(
            "provider-smoke-state",
            "provider",
            "Active provider smoke test",
            "ok",
            `${activeEntry.label} passed its latest smoke test.`,
            ["AI_PROVIDER", "LLM_PROVIDER"],
          ),
        );
      } else if (activeEntry.smokeState === "failed") {
        checks.push(
          check(
            "provider-smoke-state",
            "provider",
            "Active provider smoke test",
            "warn",
            `${activeEntry.label} failed its latest smoke test.`,
            ["AI_PROVIDER", "LLM_PROVIDER"],
            activeEntry.suggestedFix ??
              `Run Test on ${activeEntry.label} after fixing credentials or configuration.`,
          ),
        );
      } else if (activeEntry.smokeState === "stale") {
        checks.push(
          check(
            "provider-smoke-state",
            "provider",
            "Active provider smoke test",
            "warn",
            `${activeEntry.label} smoke test is stale after a provider or configuration change.`,
            ["AI_PROVIDER", "LLM_PROVIDER"],
            `Click Test on ${activeEntry.label} in AI Providers to re-verify.`,
          ),
        );
      }
    }

    checks.push(...buildFallbackRecommendation(registry, activeEntry));
  }

  return checks;
}

type RegistryInput = NonNullable<SetupDoctorInput["providerRegistry"]>;
type RegistryEntry = RegistryInput["providers"][number];

function isReadyFallback(entry: RegistryEntry): boolean {
  return (
    entry.canActivate &&
    !entry.active &&
    entry.status === "ready" &&
    entry.smokeState !== "failed" &&
    entry.smokeState !== "stale"
  );
}

/**
 * Advisory only: recommends a ready fallback provider. It never changes the
 * active provider or the saved fallback order.
 */
function buildFallbackRecommendation(
  registry: RegistryInput,
  activeEntry: RegistryEntry | undefined,
): SetupDoctorCheck[] {
  const degraded =
    !!activeEntry &&
    (activeEntry.status !== "ready" ||
      activeEntry.smokeState === "failed" ||
      activeEntry.smokeState === "stale");
  const unverified = !!activeEntry && activeEntry.smokeState === "not_run";
  const configured = registry.fallbackOrder ?? [];
  const readyConfigured = registry.providers.filter(
    (entry) => configured.includes(entry.id) && isReadyFallback(entry),
  );

  if (configured.length > 0 && readyConfigured.length > 0) {
    return [
      check(
        "provider-fallback-order",
        "provider",
        "Fallback providers",
        "ok",
        `${readyConfigured.length} of ${configured.length} configured fallback providers are ready.`,
        ["AI_PROVIDER_FALLBACK_ORDER"],
      ),
    ];
  }

  const suggestion = registry.providers.find(isReadyFallback);
  if (!suggestion) {
    return degraded
      ? [
          check(
            "provider-fallback-recommendation",
            "provider",
            "Fallback providers",
            "warn",
            "No ready fallback provider was detected for the current provider.",
            ["AI_PROVIDER_FALLBACK_ORDER"],
            "Set up and test a second provider in AI Providers, then add it to the fallback order.",
          ),
        ]
      : [];
  }

  const reason =
    configured.length > 0
      ? "None of the configured fallback providers are ready."
      : degraded || unverified
        ? "The active provider is unverified or degraded and no fallback is configured."
        : "No fallback provider is configured.";
  return [
    check(
      "provider-fallback-recommendation",
      "provider",
      "Fallback providers",
      degraded ? "warn" : "ok",
      `${reason} ${suggestion.label} is ready and could serve as a fallback.`,
      ["AI_PROVIDER_FALLBACK_ORDER"],
      `Optionally add ${suggestion.label} to the fallback order in AI Providers. The active provider is never switched automatically.`,
    ),
  ];
}
