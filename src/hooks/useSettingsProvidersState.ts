"use client";

import { useCallback, useState } from "react";
import {
  fetchProviderStatus,
  fetchProvidersRegistry,
  type ProviderRegistryResponse,
} from "@/lib/settings/client-api";

export function useSettingsProvidersState() {
  const [providersRegistry, setProvidersRegistry] =
    useState<ProviderRegistryResponse | null>(null);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [detectingProviderId, setDetectingProviderId] = useState<string | null>(
    null,
  );
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    null,
  );
  const [providersError, setProvidersError] = useState<string | null>(null);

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

  return {
    providersRegistry,
    providersLoading,
    detectingProviderId,
    selectedProviderId,
    providersError,
    setSelectedProviderId,
    loadProviders,
    detectProvider,
  };
}
