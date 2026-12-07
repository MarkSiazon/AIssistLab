"use client";

import type { ProviderActionNotice } from "@/hooks/useSettingsProvidersState";
import type {
  ProviderRegistryResponse,
  ProviderSummary,
} from "@/lib/settings/client-api";
import { ProviderRoutingPanel } from "@/components/settings/ProviderRoutingPanel";
import {
  formatRelativeCheckedTime,
  groupProvidersByCategory,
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
  testingProviderId: string | null;
  loginProviderId: string | null;
  activatingProviderId: string | null;
  selectedProviderId: string | null;
  error: string | null;
  notice: ProviderActionNotice | null;
  claudeActionLoading: boolean;
  claudeTestLoading: boolean;
  profileActionsDisabled: boolean;
  onSelectProvider: (providerId: string) => void;
  onDetectAll: () => void;
  onDetectProvider: (providerId: string) => void;
  onOpenProviderLogin: (providerId: string) => void;
  onTestProvider: (providerId: string) => void;
  onSetActiveProvider: (providerId: string) => void;
}

export function AiProvidersPanel({
  registry,
  loading,
  detectingProviderId,
  testingProviderId,
  loginProviderId,
  activatingProviderId,
  selectedProviderId,
  error,
  notice,
  claudeActionLoading,
  claudeTestLoading,
  profileActionsDisabled,
  onSelectProvider,
  onDetectAll,
  onDetectProvider,
  onOpenProviderLogin,
  onTestProvider,
  onSetActiveProvider,
}: AiProvidersPanelProps) {
  const providers = registry?.providers ?? [];
  const providerGroups = groupProvidersByCategory(providers);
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
            Local runtime discovery, explicit smoke tests, and active provider
            switching. Passive discovery never runs login or generation
            automatically.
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
        <div
          className="settings-providers-alert settings-providers-alert-error"
          role="status"
        >
          {error}
        </div>
      )}

      {!error && notice && (
        <div
          className={`settings-providers-alert ${
            notice.tone === "error"
              ? "settings-providers-alert-error"
              : "settings-providers-alert-ok"
          }`}
          role="status"
        >
          {notice.text}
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
            className="settings-providers-groups"
            aria-label="Registered AI providers"
          >
            {providerGroups.map((group) => (
              <div
                key={group.id}
                className="settings-providers-group"
              >
                <div className="settings-providers-group-header">
                  <div className="min-w-0">
                    <h3 className="settings-providers-group-title">
                      {group.title}
                    </h3>
                    <p className="settings-providers-group-description">
                      {group.description}
                    </p>
                  </div>
                  <span className="settings-providers-group-count">
                    {group.providers.filter((item) => item.installed).length}/
                    {group.providers.length} ready
                  </span>
                </div>

                <div
                  className="settings-providers-grid"
                  role="list"
                  aria-label={group.title}
                >
                  {group.providers.map((provider) => {
                    const tone = providerStatusTone(provider.status);
                    const isSelected = selectedProvider?.id === provider.id;
                    const isDetecting = detectingProviderId === provider.id;
                    const isClaudeCli = provider.id === "claude_code_cli";
                    const isPanDev = provider.id === "pandev_gateway";
                    const isLiteLlm = provider.id === "litellm";
                    const isAnthropicApi = provider.id === "anthropic_api";

                    const isOpeningLogin = isClaudeCli
                      ? claudeActionLoading
                      : loginProviderId === provider.id;
                    const isTesting = isClaudeCli
                      ? claudeTestLoading
                      : testingProviderId === provider.id;
                    const isActivating = activatingProviderId === provider.id;

                    const canOpenLogin =
                      provider.supportsLogin &&
                      provider.installed &&
                      (!isClaudeCli || !profileActionsDisabled);
                    const canTest =
                      provider.supportsTest &&
                      (provider.installed || isPanDev || isLiteLlm) &&
                      (!isClaudeCli || !profileActionsDisabled);
                    const canSetActive =
                      !provider.active &&
                      provider.canActivate &&
                      (provider.installed || isPanDev || isAnthropicApi);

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
                            onClick={() => onOpenProviderLogin(provider.id)}
                            disabled={!canOpenLogin || isOpeningLogin}
                            title={
                              !provider.supportsLogin
                                ? `${provider.label} uses HTTP server or API key configuration instead of interactive CLI login`
                                : !provider.installed
                                  ? `Install ${provider.label} before opening login`
                                  : `Open ${provider.label} login flow`
                            }
                            className="ui-button ui-button-secondary settings-provider-action text-xs"
                          >
                            {isOpeningLogin ? "Opening..." : "Open Login"}
                          </button>
                          <button
                            type="button"
                            onClick={() => onTestProvider(provider.id)}
                            disabled={!canTest || isTesting}
                            title={
                              canTest
                                ? `Run ${provider.label} smoke test`
                                : `Install or configure ${provider.label} before running Test`
                            }
                            className="ui-button ui-button-secondary settings-provider-action text-xs"
                          >
                            {isTesting ? "Testing..." : "Test"}
                          </button>
                          <button
                            type="button"
                            onClick={() => onSetActiveProvider(provider.id)}
                            disabled={!canSetActive || isActivating}
                            title={
                              provider.active
                                ? "Currently active provider"
                                : canSetActive
                                  ? `Switch active chat provider to ${provider.label}`
                                  : `Install or configure ${provider.label} before activating`
                            }
                            className="ui-button ui-button-secondary settings-provider-action text-xs"
                          >
                            {isActivating
                              ? "Activating..."
                              : provider.active
                                ? "Active"
                                : "Set Active"}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          <ProviderRoutingPanel
            key={registry.fallbackOrder.join(",")}
            registry={registry}
            onSaved={onDetectAll}
          />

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

              {selectedProvider.lastSmokeTest && (
                <p className="settings-provider-details-message">
                  Last smoke test ({selectedProvider.lastSmokeTest.status}
                  {selectedProvider.lastSmokeTest.errorCategory
                    ? ` · ${selectedProvider.lastSmokeTest.errorCategory}`
                    : ""}
                  ): {selectedProvider.lastSmokeTest.message}
                </p>
              )}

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
          {loading
            ? "Detecting local AI providers..."
            : "Provider registry unavailable."}
        </div>
      )}
    </section>
  );
}
