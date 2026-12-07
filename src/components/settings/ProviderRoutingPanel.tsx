"use client";

import { useState } from "react";
import { saveProviderFallbackOrder } from "@/lib/settings/client-api";
import type { ProviderRegistryResponse } from "@/lib/settings/client-api";
import {
  ROUTING_CAPABILITIES,
  isRoutingCapability,
  resolveRoutingCandidates,
  routingCapabilityLabel,
} from "@/lib/providers/routing";
import type { ProviderRoutingCapability } from "@/lib/providers/types";

interface ProviderRoutingPanelProps {
  registry: ProviderRegistryResponse;
  onSaved: () => void;
}

export function ProviderRoutingPanel({
  registry,
  onSaved,
}: ProviderRoutingPanelProps) {
  const [order, setOrder] = useState<string[]>(registry.fallbackOrder);
  const [pendingId, setPendingId] = useState("");
  const [capability, setCapability] =
    useState<ProviderRoutingCapability>("default");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  const labelFor = (id: string) =>
    registry.providers.find((provider) => provider.id === id)?.label ?? id;
  const addable = registry.providers.filter(
    (provider) =>
      provider.canActivate &&
      !provider.active &&
      !order.includes(provider.id),
  );
  const dirty = order.join(",") !== registry.fallbackOrder.join(",");
  const candidates = resolveRoutingCandidates({
    providers: registry.providers,
    capability,
    primaryId: registry.activeProviderId,
    fallbackOrder: order,
  });

  function move(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    const next = [...order];
    [next[index], next[target]] = [next[target], next[index]];
    setOrder(next);
  }

  async function save() {
    setSaving(true);
    setMessage(null);
    try {
      await saveProviderFallbackOrder(order);
      setMessage({ ok: true, text: "Fallback order saved and applied." });
      onSaved();
    } catch (err) {
      setMessage({
        ok: false,
        text:
          err instanceof Error ? err.message : "Unable to save fallback order.",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="settings-routing"
      role="group"
      aria-labelledby="settings-routing-title"
    >
      <h3 id="settings-routing-title" className="settings-providers-group-title">
        Routing &amp; Fallback
      </h3>
      <p className="settings-providers-group-description">
        When the active provider fails with an unavailable error, chat tries
        these providers in order. The active provider is never switched
        automatically.
      </p>

      <ol className="settings-routing-list" aria-label="Fallback provider order">
        {order.length === 0 && (
          <li className="settings-routing-empty">No fallback providers set.</li>
        )}
        {order.map((id, index) => (
          <li key={id} className="settings-routing-item">
            <span className="settings-routing-name">
              {index + 1}. {labelFor(id)}
            </span>
            <span className="settings-routing-buttons">
              <button
                type="button"
                className="ui-button ui-button-secondary text-xs"
                onClick={() => move(index, -1)}
                disabled={index === 0}
              >
                Up
              </button>
              <button
                type="button"
                className="ui-button ui-button-secondary text-xs"
                onClick={() => move(index, 1)}
                disabled={index === order.length - 1}
              >
                Down
              </button>
              <button
                type="button"
                className="ui-button ui-button-secondary text-xs"
                onClick={() => setOrder(order.filter((item) => item !== id))}
              >
                Remove
              </button>
            </span>
          </li>
        ))}
      </ol>

      <div className="settings-routing-controls">
        <select
          aria-label="Fallback provider to add"
          className="settings-routing-select"
          value={pendingId}
          onChange={(event) => setPendingId(event.target.value)}
        >
          <option value="">Choose provider…</option>
          {addable.map((provider) => (
            <option key={provider.id} value={provider.id}>
              {provider.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="ui-button ui-button-secondary text-xs"
          disabled={!pendingId}
          onClick={() => {
            setOrder([...order, pendingId]);
            setPendingId("");
          }}
        >
          Add Fallback
        </button>
        <button
          type="button"
          className="ui-button ui-button-secondary text-xs"
          disabled={!dirty || saving}
          onClick={save}
        >
          {saving ? "Saving..." : "Save Fallback Order"}
        </button>
      </div>
      {message && (
        <div
          className={`settings-providers-alert ${
            message.ok
              ? "settings-providers-alert-ok"
              : "settings-providers-alert-error"
          }`}
          role="status"
        >
          {message.text}
        </div>
      )}

      <div className="settings-routing-controls">
        <label htmlFor="settings-routing-capability" className="text-xs">
          Capability routing
        </label>
        <select
          id="settings-routing-capability"
          className="settings-routing-select"
          value={capability}
          onChange={(event) => {
            if (isRoutingCapability(event.target.value)) {
              setCapability(event.target.value);
            }
          }}
        >
          {ROUTING_CAPABILITIES.map((item) => (
            <option key={item} value={item}>
              {routingCapabilityLabel(item)}
            </option>
          ))}
        </select>
      </div>
      <p className="settings-providers-group-description">
        {capability === "local_only"
          ? "Local only routes to local model servers exclusively; hosted gateways are never used. "
          : ""}
        {candidates.length > 0
          ? `Order: ${candidates.map(labelFor).join(" → ")}`
          : "No eligible provider for this capability."}
      </p>

      <h3 className="settings-providers-group-title">Recent Provider Events</h3>
      {registry.observability.length === 0 ? (
        <p className="settings-providers-group-description">
          No provider events recorded yet.
        </p>
      ) : (
        <ul
          className="settings-routing-events"
          aria-label="Recent provider events"
        >
          {registry.observability.slice(0, 10).map((event, index) => (
            <li
              key={`${event.timestamp}-${index}`}
              className="settings-routing-event"
            >
              {labelFor(event.providerId)} · {event.status} ·{" "}
              {event.latencyBucket}
              {event.errorCategory ? ` · ${event.errorCategory}` : ""} · smoke{" "}
              {event.smokeTestState} · {event.capability}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
