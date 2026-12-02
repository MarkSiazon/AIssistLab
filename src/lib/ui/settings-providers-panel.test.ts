import assert from "node:assert/strict";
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

assert.equal(providerKindLabel("agent_cli"), "CLI");
assert.equal(providerKindLabel("local_model_server"), "Local server");
assert.equal(providerKindLabel("api_gateway"), "API gateway");
assert.equal(providerKindLabel("api_direct"), "Direct API");

assert.equal(providerInstallLabel(true), "Installed");
assert.equal(providerInstallLabel(false), "Not found");

assert.equal(providerAuthLabel("signed_in"), "Signed in");
assert.equal(providerAuthLabel("not_signed_in"), "Not signed in");
assert.equal(providerAuthLabel("needs_key"), "Needs key");
assert.equal(providerAuthLabel("not_checked"), "Not checked");
assert.equal(providerAuthLabel("unknown"), "Unknown");

assert.equal(providerSmokeLabel("passed"), "Passed");
assert.equal(providerSmokeLabel("failed"), "Failed");
assert.equal(providerSmokeLabel("stale"), "Stale");
assert.equal(providerSmokeLabel("not_run"), "Not run");

assert.equal(providerStatusLabel("ready"), "Ready");
assert.equal(providerStatusLabel("missing"), "Not installed");
assert.equal(providerStatusLabel("needs_auth"), "Needs setup");
assert.equal(providerStatusTone("ready"), "ok");
assert.equal(providerStatusTone("needs_auth"), "warn");
assert.equal(providerStatusTone("failed"), "error");
assert.equal(providerStatusTone("missing"), "neutral");

assert.equal(providerCapabilityLabel("headless_text"), "Headless text");
assert.equal(providerCapabilityLabel("local_only"), "Local-only");

const now = Date.parse("2026-12-01T12:05:00.000Z");
assert.equal(formatRelativeCheckedTime("2026-12-01T12:04:55.000Z", now), "Just now");
assert.equal(formatRelativeCheckedTime("2026-12-01T12:04:30.000Z", now), "30s ago");
assert.equal(formatRelativeCheckedTime("2026-12-01T12:00:00.000Z", now), "5m ago");
assert.equal(formatRelativeCheckedTime("invalid-date", now), "Recently");

console.log("Settings providers panel helper tests passed");
