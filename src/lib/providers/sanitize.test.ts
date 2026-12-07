import assert from "node:assert/strict";
import {
  getCommandSourceLabel,
  sanitizeProviderSummary,
  sanitizeProviderText,
  sanitizeProviderValue,
} from "@/lib/providers/sanitize";
import type { PublicProviderSummary } from "@/lib/providers/types";

const mockEnv = {
  USERPROFILE: "C:\\Users\\AliceDev",
  HOME: "/home/alicedev",
};

// 1. Emails, usernames, home paths (Windows, macOS, Linux)
const rawPathsAndIdentity = [
  "User: alice.dev@corp.example",
  "Windows: C:\\Users\\AliceDev\\.claude-profiles\\work-account\\oauth-token.json",
  "macOS: /Users/bobsmith/.gemini/credentials.json",
  "Linux: /home/charlie/.codex/auth.json",
  "Organization: Acme Secret Corp",
  "Tenant: tenant_99887766",
  "Org ID: org_secret1234",
].join("\n");

const sanitizedIdentity = sanitizeProviderText(rawPathsAndIdentity, mockEnv);
assert.equal(sanitizedIdentity.includes("AliceDev"), false, "Windows username must be redacted");
assert.equal(sanitizedIdentity.includes("bobsmith"), false, "macOS username must be redacted");
assert.equal(sanitizedIdentity.includes("charlie"), false, "Linux username must be redacted");
assert.equal(sanitizedIdentity.includes("alice.dev@corp.example"), false, "Email must be redacted");
assert.equal(sanitizedIdentity.includes("work-account"), false, "Profile basename must be hidden");
assert.equal(sanitizedIdentity.includes("Acme Secret Corp"), false, "Org name must be redacted");
assert.equal(sanitizedIdentity.includes("tenant_99887766"), false, "Tenant ID must be redacted");
assert.equal(sanitizedIdentity.includes("org_secret1234"), false, "Org ID must be redacted");
assert.equal(sanitizedIdentity.includes("credentials.json"), false, "Credentials filename must be redacted");
assert.equal(sanitizedIdentity.includes("auth.json"), false, "Auth filename must be redacted");

// 2. API keys, Bearer tokens, Authorization headers
const rawSecrets = [
  "ANTHROPIC_API_KEY=sk-ant-api03-verysecretvalue12345",
  "OPENAI_API_KEY=sk-proj-abc1234567890",
  "GEMINI_API_KEY=AIzaSyDummyKey1234567890",
  "GH_TOKEN=ghp_1234567890abcdef123456",
  "PANDEV_API_KEY=pandev_live_secret_987654",
  "LITELLM_API_KEY=litellm_proxy_secret_554433",
  "OPENROUTER_API_KEY=sk-or-v1-openroutersecret98765",
  "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
  "x-api-key: super-secret-header-value",
].join("\n");

const sanitizedSecrets = sanitizeProviderText(rawSecrets, mockEnv);
assert.equal(sanitizedSecrets.includes("verysecretvalue"), false, "Anthropic key must be redacted");
assert.equal(sanitizedSecrets.includes("sk-proj-abc"), false, "OpenAI key must be redacted");
assert.equal(sanitizedSecrets.includes("AIzaSyDummyKey"), false, "Google API key must be redacted");
assert.equal(sanitizedSecrets.includes("ghp_1234567890"), false, "GitHub token must be redacted");
assert.equal(sanitizedSecrets.includes("pandev_live_secret"), false, "PanDev key must be redacted");
assert.equal(sanitizedSecrets.includes("litellm_proxy_secret"), false, "LiteLLM key must be redacted");
assert.equal(sanitizedSecrets.includes("openroutersecret"), false, "OpenRouter key must be redacted");
assert.equal(sanitizedSecrets.includes("eyJhbGciOi"), false, "Bearer JWT must be redacted");
assert.equal(sanitizedSecrets.includes("super-secret-header-value"), false, "x-api-key header must be redacted");

// 3. Nested JSON status payload sanitization
const nestedPayload = {
  loggedIn: true,
  email: "dev@company.org",
  organization: "Secret Org Inc",
  org_id: "org_123456",
  tenantId: "tenant_abcdef",
  tokenPath: "C:\\Users\\AliceDev\\.claude\\tokens.json",
  nested: {
    apiKey: "sk-ant-nested-secret",
    username: "alicedev",
    note: "Loaded from /Users/alicedev/.qwen/credentials.json",
  },
};

const sanitizedNested = sanitizeProviderValue(nestedPayload, mockEnv);
assert.equal(sanitizedNested.safe, true);
const serialized = JSON.stringify(sanitizedNested.value);
assert.equal(serialized.includes("dev@company.org"), false);
assert.equal(serialized.includes("Secret Org Inc"), false);
assert.equal(serialized.includes("org_123456"), false);
assert.equal(serialized.includes("tenant_abcdef"), false);
assert.equal(serialized.includes("AliceDev"), false);
assert.equal(serialized.includes("sk-ant-nested-secret"), false);
assert.equal(serialized.includes("alicedev"), false);
assert.equal(serialized.includes("credentials.json"), false);

// 4. Generic command source labels
assert.equal(getCommandSourceLabel("path", "agent_cli"), "Installed from PATH");
assert.equal(getCommandSourceLabel("known_path", "agent_cli"), "Installed from native location");
assert.equal(getCommandSourceLabel("missing", "agent_cli"), "Not found");
assert.equal(getCommandSourceLabel("server", "api_direct"), "API key present");
assert.equal(getCommandSourceLabel("server", "api_gateway"), "Endpoint configured");

// 5. sanitizeProviderSummary scrubs all fields
const summary: PublicProviderSummary = {
  id: "gemini_cli",
  label: "Gemini CLI",
  kind: "agent_cli",
  active: false,
  installed: true,
  status: "installed",
  authState: "not_checked",
  smokeState: "not_run",
  supportsTest: true,
  supportsLogin: true,
  canActivate: true,
  commandSource: "path",
  commandSourceLabel: "Installed from PATH",
  commandDisplay: "C:\\Users\\AliceDev\\bin\\gemini.exe",
  versionDisplay: "gemini 1.2.3 (User: alice@corp.example)",
  message: "Found at /home/alicedev/.gemini/auth.json",
  suggestedFix: "Avoid leaking Bearer secretToken12345",
  warnings: ["Organization: SecretCorp"],
  capabilities: ["headless_text"],
  routingTags: [],
  sanitizedDetails: {
    email: "alice@corp.example",
    readOnlyDiscovery: true,
  },
  checkedAt: "2026-12-01T00:00:00.000Z",
};

const safeSummary = sanitizeProviderSummary(summary, mockEnv);
const summaryJson = JSON.stringify(safeSummary);
assert.equal(summaryJson.includes("AliceDev"), false);
assert.equal(summaryJson.includes("alicedev"), false);
assert.equal(summaryJson.includes("alice@corp.example"), false);
assert.equal(summaryJson.includes("secretToken12345"), false);
assert.equal(summaryJson.includes("SecretCorp"), false);
assert.equal(safeSummary.sanitizedDetails?.email, "[redacted]");
assert.equal(safeSummary.sanitizedDetails?.readOnlyDiscovery, true);

console.log("Provider sanitization tests passed");
