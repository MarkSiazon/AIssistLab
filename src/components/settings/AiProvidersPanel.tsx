"use client";

import type {
  ProviderRegistryResponse,
  ProviderSummary,
} from "@/lib/settings/client-api";
import {
  formatRelativeCheckedTime,
  providerAuthLabel,
  providerCapabilityLabel,
  providerInstallLabel,
  providerKindLabel,
  providerSmokeLabel,
  providerStatusLabel,
  providerStatusTone,
} from "@/lib/ui/settings-providers-panel";

interface AiProvidersPanelProps {
  registry: ProviderRegistryResponse | null;
  loading: boolean;
  detectingProviderId: string | null;
  selectedProviderId: string | null;
  error: string | null;
  claudeActionLoading: boolean;
  claudeTestLoading: boolean;
  profileActionsDisabled: boolean;
  onSelectProvider: (providerId: string) => void;
  onDetectAll: () => void;
  onDetectProvider: (providerId: string) => void;
  onOpenClaudeLogin: () => void;
  onTestClaudeCli: () => void;
}

export function AiProvidersPanel({
  registry,
  loading,
  detectingProviderId,
  selectedProviderId,
  error,
  claudeActionLoading,
  claudeTestLoading,
  profileActionsDisabled,
  onSelectProvider,
  onDetectAll,
  onDetectProvider,
  onOpenClaudeLogin,
  onTestClaudeCli,
}: AiProvidersPanelProps) {
  const providers = registry?.providers ?? [];
  const activeProvider =
    providers.find((item) => item.id === registry?.activeProviderId) ?? null;
  const selectedProvider: ProviderSummary | null =
    providers.find((item) => item.id === selectedProviderId) ??
    activeProvider ??
    providers[0] ??
    null;

  return (
    <section
      className="settings-providers-panel"
      aria-labelledby="settings-ai-providers-title"
    >
      <div className="settings-providers-header">
        <div className="min-w-0">
          <h2
            id="settings-ai-providers-title"
            className="settings-providers-title"
          >
            AI Providers
          </h2>
          <p className="settings-providers-subtitle">
            Local runtime discovery and sanitized readiness checks. Passive
            discovery never runs login or generation automatically.
          </p>
        </div>
        <button
          type="button"
          onClick={onDetectAll}
          disabled={loading}
          className="ui-button ui-button-secondary settings-providers-detect-all text-xs"
        >
          {loading ? "Detecting..." : "Detect All"}
        </button>
      </div>

      {error && (
        <div className="settings-providers-alert settings-providers-alert-error" role="status">
          {error}
        </div>
      )}

      {registry ? (
        <>
          <div className="settings-providers-summary">
            <div className="settings-providers-summary-item">
              <span className="settings-providers-summary-label">
                Active Provider
              </span>
              <span className="settings-providers-summary-value">
                {activeProvider?.label ?? registry.activeProviderId}
              </span>
            </div>
            <div className="settings-providers-summary-item">
              <span className="settings-providers-summary-label">
                Detected Locally
              </span>
              <span className="settings-providers-summary-value">
                {registry.installedCount} installed · {registry.missingCount} not found
              </span>
            </div>
            <div className="settings-providers-summary-item">
              <span className="settings-providers-summary-label">
                Last Checked
              </span>
              <span className="settings-providers-summary-value">
                {formatRelativeCheckedTime(registry.checkedAt)}
              </span>
            </div>
          </div>

          <div
            className="settings-providers-grid"
            role="list"
            aria-label="Registered AI providers"
          >
            {providers.map((provider) => {
              const tone = providerStatusTone(provider.status);
              const isSelected = selectedProvider?.id === provider.id;
              const isDetecting = detectingProviderId === provider.id;
              const isClaudeCli = provider.id === "claude_code_cli";

              return (
                <article
                  key={provider.id}
                  role="listitem"
                  className={`settings-provider-card settings-provider-card-${tone}${
                    isSelected ? " settings-provider-card-selected" : ""
                  }`}
                >
                  <div className="settings-provider-card-head">
                    <button
                      type="button"
                      onClick={() => onSelectProvider(provider.id)}
                      className="settings-provider-card-select"
                      aria-pressed={isSelected}
                    >
                      <span className="settings-provider-card-name">
                        {provider.label}
                      </span>
                      <span className="settings-provider-card-kind">
                        {providerKindLabel(provider.kind)}
                      </span>
                    </button>
                    <div className="settings-provider-card-badges">
                      <span
                        className={`settings-provider-badge settings-provider-badge-${tone}`}
                      >
                        {providerStatusLabel(provider.status)}
                      </span>
                      <span
                        className={`settings-provider-badge ${
                          provider.active
                            ? "settings-provider-badge-active"
                            : "settings-provider-badge-neutral"
                        }`}
                      >
                        {provider.active ? "Active" : "Inactive"}
                      </span>
                    </div>
                  </div>

                  <dl className="settings-provider-meta">
                    <div className="settings-provider-meta-row">
                      <dt>Install</dt>
                      <dd>{providerInstallLabel(provider.installed)}</dd>
                    </div>
                    <div className="settings-provider-meta-row">
                      <dt>Auth</dt>
                      <dd>{providerAuthLabel(provider.authState)}</dd>
                    </div>
                    <div className="settings-provider-meta-row">
                      <dt>Smoke</dt>
                      <dd>{providerSmokeLabel(provider.smokeState)}</dd>
                    </div>
                    <div className="settings-provider-meta-row">
                      <dt>Checked</dt>
                      <dd>{formatRelativeCheckedTime(provider.checkedAt)}</dd>
                    </div>
                  </dl>

                  <div className="settings-provider-actions">
                    <button
                      type="button"
                      onClick={() => onDetectProvider(provider.id)}
                      disabled={loading || isDetecting}
                      className="ui-button ui-button-secondary settings-provider-action text-xs"
                    >
                      {isDetecting ? "Detecting..." : "Detect"}
                    </button>
                    <button
                      type="button"
                      onClick={isClaudeCli ? onOpenClaudeLogin : undefined}
                      disabled={
                        !isClaudeCli ||
                        !provider.installed ||
                        claudeActionLoading ||
                        profileActionsDisabled
                      }
                      title={
                        isClaudeCli
                          ? "Open local Claude login flow"
                          : "Provider login helpers arrive in V2.2"
                      }
                      className="ui-button ui-button-secondary settings-provider-action text-xs"
                    >
                      {isClaudeCli && claudeActionLoading
                        ? "Opening..."
                        : "Open Login"}
                    </button>
                    <button
                      type="button"
                      onClick={isClaudeCli ? onTestClaudeCli : undefined}
                      disabled={
                        !isClaudeCli ||
                        !provider.installed ||
                        claudeTestLoading ||
                        profileActionsDisabled
                      }
                      title={
                        isClaudeCli
                          ? "Run Claude CLI smoke test"
                          : "Multi-provider smoke tests arrive in V2.2"
                      }
                      className="ui-button ui-button-secondary settings-provider-action text-xs"
                    >
                      {isClaudeCli && claudeTestLoading
                        ? "Testing..."
                        : "Test"}
                    </button>
                    <button
                      type="button"
                      disabled
                      title={
                        provider.active
                          ? "Currently active provider"
                          : "Registry-backed active provider switching arrives in V2.3"
                      }
                      className="ui-button ui-button-secondary settings-provider-action text-xs"
                    >
                      {provider.active ? "Active" : "Set Active"}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>

          {selectedProvider && (
            <div className="settings-provider-details">
              <div className="settings-provider-details-head">
                <h3 className="settings-provider-details-title">
                  {selectedProvider.label} Details
                </h3>
                <span className="settings-provider-card-kind">
                  {providerKindLabel(selectedProvider.kind)}
                </span>
              </div>

              <div className="settings-provider-details-grid">
                <div className="settings-provider-detail-item">
                  <div className="settings-provider-detail-label">Source</div>
                  <div
                    className="settings-provider-detail-value"
                    title={selectedProvider.commandSourceLabel}
                  >
                    {selectedProvider.commandSourceLabel}
                  </div>
                </div>
                {selectedProvider.commandDisplay && (
                  <div className="settings-provider-detail-item">
                    <div className="settings-provider-detail-label">Command</div>
                    <div
                      className="settings-provider-detail-value"
                      title={selectedProvider.commandDisplay}
                    >
                      {selectedProvider.commandDisplay}
                    </div>
                  </div>
                )}
                {selectedProvider.versionDisplay && (
                  <div className="settings-provider-detail-item">
                    <div className="settings-provider-detail-label">Version</div>
                    <div
                      className="settings-provider-detail-value"
                      title={selectedProvider.versionDisplay}
                    >
                      {selectedProvider.versionDisplay}
                    </div>
                  </div>
                )}
              </div>

              <p className="settings-provider-details-message">
                {selectedProvider.message}
              </p>

              {selectedProvider.suggestedFix && (
                <p className="settings-provider-details-fix">
                  Next action: {selectedProvider.suggestedFix}
                </p>
              )}

              {selectedProvider.warnings.length > 0 && (
                <ul className="settings-provider-warnings">
                  {selectedProvider.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              )}

              {selectedProvider.capabilities.length > 0 && (
                <div className="settings-provider-capabilities">
                  {selectedProvider.capabilities.map((cap) => (
                    <span
                      key={cap}
                      className="settings-provider-capability-chip"
                    >
                      {providerCapabilityLabel(cap)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="settings-providers-loading" role="status">
          {loading ? "Detecting local AI providers..." : "Provider registry unavailable."}
        </div>
      )}
    </section>
  );
}
