export {
  createProviderRegistry,
  discoverAllProviders,
  getDefaultProviderRegistry,
  getRegisteredProviderStatus,
  launchRegisteredProviderLogin,
  resolveActiveRegisteredProvider,
  runRegisteredProviderTest,
} from "@/lib/providers/registry";
export {
  sanitizeProviderDetails,
  sanitizeProviderText,
} from "@/lib/providers/sanitize";
export {
  buildSanitizedCliEnv,
  categorizeSmokeFailure,
  clearProviderSmokeStates,
} from "@/lib/providers/smoke-state";
export { discoverCliCommand } from "@/lib/providers/discovery";
export { validateProviderEndpoint } from "@/lib/providers/http-endpoint";
export { createAnthropicApiAdapter } from "@/lib/providers/adapters/anthropic-api";
export {
  createLiteLlmAdapter,
  createOpenRouterAdapter,
} from "@/lib/providers/adapters/api-gateways";
export { createClaudeCliAdapter } from "@/lib/providers/adapters/claude-cli";
export {
  createTier1CliAdapters,
  createTier2CliAdapters,
  createTier3CliAdapters,
} from "@/lib/providers/adapters/cli-adapter";
export {
  createLmStudioAdapter,
  createOllamaAdapter,
} from "@/lib/providers/adapters/local-model-servers";
export { createPanDevGatewayAdapter } from "@/lib/providers/adapters/pandev-gateway";
export type {
  LoginLaunchResult,
  ProviderSelection,
  PublicProviderRegistryResponse,
  PublicProviderSummary,
  SmokeTestResult,
} from "@/lib/providers/types";
