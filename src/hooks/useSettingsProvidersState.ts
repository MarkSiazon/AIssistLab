"use client";

import { useCallback, useState } from "react";
import {
  fetchProviderStatus,
  fetchProvidersRegistry,
  openRegisteredProviderLogin,
  setActiveRegisteredProvider,
  testRegisteredProvider,
  type ProviderRegistryResponse,
  type ProviderSelectionPayload,
  type ProviderSmokeTestResult,
} from "@/lib/settings/client-api";

export interface ProviderActionNotice {
  tone: "ok" | "error";
  text: string;
}

export function useSettingsProvidersState() {
  const [providersRegistry, setProvidersRegistry] =
    useState<ProviderRegistryResponse | null>(null);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [detectingProviderId, setDetectingProviderId] = useState<string | null>(
    null,
  );
  const [testingProviderId, setTestingProviderId] = useState<string | null>(
    null,
  );
  const [loginProviderId, setLoginProviderId] = useState<string | null>(null);
  const [activatingProviderId, setActivatingProviderId] = useState<
    string | null
  >(null);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    null,
  );
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [providerNotice, setProviderNotice] =
    useState<ProviderActionNotice | null>(null);

  const loadProviders = useCallback(async (forceRefresh = false) => {
    setProvidersLoading(true);
    setProvidersError(null);
    try {
      const data = await fetchProvidersRegistry(forceRefresh);
      setProvidersRegistry(data);
      setSelectedProviderId((current) => {
        if (current && data.providers.some((p) => p.id === current)) {
          return current;
        }
        return data.activeProviderId || data.providers[0]?.id || null;
      });
    } catch (err) {
      setProvidersError(
        err instanceof Error ? err.message : "Unable to load AI providers.",
      );
    } finally {
      setProvidersLoading(false);
    }
  }, []);

  const detectProvider = useCallback(async (providerId: string) => {
    setDetectingProviderId(providerId);
    setProvidersError(null);
    try {
      const updated = await fetchProviderStatus(providerId, true);
      setProvidersRegistry((current) => {
        if (!current) return current;
        const providers = current.providers.map((item) =>
          item.id === providerId ? updated : item,
        );
        const installedCount = providers.filter((p) => p.installed).length;
        return {
          ...current,
          providers,
          checkedAt: updated.checkedAt,
          installedCount,
          missingCount: providers.length - installedCount,
        };
      });
      setSelectedProviderId(providerId);
    } catch (err) {
      setProvidersError(
        err instanceof Error
          ? err.message
          : "Unable to refresh provider status.",
      );
    } finally {
      setDetectingProviderId(null);
    }
  }, []);

  const testProvider = useCallback(
    async (
      providerId: string,
      selection?: ProviderSelectionPayload,
      onAfterTest?: () => void,
    ): Promise<ProviderSmokeTestResult | null> => {
      setTestingProviderId(providerId);
      setProvidersError(null);
      setProviderNotice(null);
      setSelectedProviderId(providerId);
      try {
        const result = await testRegisteredProvider(providerId, selection);
        setProviderNotice({
          tone: result.ok ? "ok" : "error",
          text: result.message,
        });
        await detectProvider(providerId);
        onAfterTest?.();
        return result;
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Provider smoke test failed.";
        setProvidersError(message);
        return null;
      } finally {
        setTestingProviderId(null);
      }
    },
    [detectProvider],
  );

  const openProviderLogin = useCallback(
    async (providerId: string, selection?: ProviderSelectionPayload) => {
      setLoginProviderId(providerId);
      setProvidersError(null);
      setProviderNotice(null);
      setSelectedProviderId(providerId);
      try {
        const result = await openRegisteredProviderLogin(providerId, selection);
        setProviderNotice({
          tone: "ok",
          text:
            result.message ||
            `Opened login command (${result.commandDisplay}).`,
        });
      } catch (err) {
        setProvidersError(
          err instanceof Error ? err.message : "Unable to open provider login.",
        );
      } finally {
        setLoginProviderId(null);
      }
    },
    [],
  );

  const activateProvider = useCallback(
    async (providerId: string, onAfterActivate?: () => void) => {
      setActivatingProviderId(providerId);
      setProvidersError(null);
      setProviderNotice(null);
      setSelectedProviderId(providerId);
      try {
        const response = await setActiveRegisteredProvider(providerId);
        setProviderNotice({
          tone: "ok",
          text: `Active provider switched to ${response.provider?.label ?? response.activeProviderId} (applied without restart).`,
        });
        await loadProviders(true);
        onAfterActivate?.();
      } catch (err) {
        setProvidersError(
          err instanceof Error
            ? err.message
            : "Unable to switch active provider.",
        );
      } finally {
        setActivatingProviderId(null);
      }
    },
    [loadProviders],
  );

  return {
    providersRegistry,
    providersLoading,
    detectingProviderId,
    testingProviderId,
    loginProviderId,
    activatingProviderId,
    selectedProviderId,
    providersError,
    providerNotice,
    setSelectedProviderId,
    loadProviders,
    detectProvider,
    testProvider,
    openProviderLogin,
    activateProvider,
  };
}
