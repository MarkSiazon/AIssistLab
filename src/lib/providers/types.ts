export type AiProviderKind =
  | "agent_cli"
  | "local_model_server"
  | "api_gateway"
  | "api_direct";

export type ProviderStatusValue =
  | "installed"
  | "missing"
  | "needs_auth"
  | "ready"
  | "blocked"
  | "failed"
  | "unknown";

export type ProviderCommandSource =
  | "explicit"
  | "known_path"
  | "path"
  | "server"
  | "missing";

export type ProviderCapability =
  | "headless_text"
  | "streaming"
  | "json_output"
  | "local_only"
  | "subscription_auth"
  | "api_key_auth"
  | "model_server"
  | "file_tools"
  | "shell_tools";

type ProviderErrorCode =
  | "provider_missing"
  | "provider_not_enabled"
  | "auth_missing"
  | "auth_blocked_by_policy"
  | "permission_required"
  | "timeout"
  | "invalid_output"
  | "execution_failed"
  | "local_only_required"
  | "production_rejected";

export type SmokeTestFailureCategory =
  | "missing_executable"
  | "not_signed_in"
  | "permission_required"
  | "policy_blocked"
  | "timeout"
  | "unknown";

export type ProviderAuthState =
  | "signed_in"
  | "not_signed_in"
  | "needs_key"
  | "not_checked"
  | "unknown";

export type ProviderSmokeState = "passed" | "failed" | "not_run" | "stale";

export type ProviderRoutingTag =
  | "fast_answer"
  | "code_edit"
  | "local_only"
  | "long_context"
  | "cheapest_gateway";

export type ProviderRoutingCapability = "default" | ProviderRoutingTag;

export type ProviderLatencyBucket =
  | "under_500ms"
  | "under_2s"
  | "under_10s"
  | "over_10s";

export type ProviderEventStatus = "success" | "error" | "fallback";

export type ProviderEventErrorCategory =
  | "unavailable"
  | "auth"
  | "policy"
  | "timeout"
  | "invalid_output"
  | "execution"
  | "unknown";

export interface ProviderObservabilityEvent {
  providerId: string;
  status: ProviderEventStatus;
  latencyBucket: ProviderLatencyBucket;
  errorCategory: ProviderEventErrorCategory | null;
  smokeTestState: ProviderSmokeState;
  capability: ProviderRoutingCapability;
  timestamp: string;
}

export interface ProviderDiscovery {
  providerId: string;
  installed: boolean;
  commandSource: ProviderCommandSource;
  commandDisplay?: string;
  versionDisplay?: string;
  warnings: string[];
}

export interface ProviderStatus {
  providerId: string;
  status: ProviderStatusValue;
  authState: ProviderAuthState;
  smokeState: ProviderSmokeState;
  message: string;
  suggestedFix?: string;
  capabilities: ProviderCapability[];
  sanitizedDetails?: Record<string, string | number | boolean | null>;
}

export interface ProviderSelection {
  profileId?: string;
  manualConfigDir?: string;
  model?: string;
  endpoint?: string;
}

export interface LoginLaunchResult {
  providerId: string;
  launched: boolean;
  commandDisplay: string;
  message?: string;
}

export interface SmokeTestResult {
  providerId: string;
  ok: boolean;
  status: "passed" | "failed" | "blocked" | "timeout" | "unknown";
  errorCategory?: SmokeTestFailureCategory;
  message: string;
  outputPreview?: string;
  testedAt: string;
  configFingerprint: string;
}

export interface GenerateInput {
  prompt: string;
  context: string;
  citations: Array<{ source: string; section?: string; score?: number }>;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}

export type GenerateEvent =
  | { type: "text"; text: string }
  | { type: "citation"; source: string; section?: string; score?: number }
  | { type: "status"; message: string }
  | { type: "error"; code: ProviderErrorCode; message: string; suggestedFix?: string };

export interface PublicProviderOutput {
  safe: true;
  value: unknown;
}

export interface ProviderDiscoveryOptions {
  forceRefresh?: boolean;
}

export interface AiRuntimeProvider {
  readonly id: string;
  readonly label: string;
  readonly kind: AiProviderKind;
  readonly capabilities: readonly ProviderCapability[];
  discover(options?: ProviderDiscoveryOptions): Promise<ProviderDiscovery>;
  getStatus(options?: ProviderDiscoveryOptions): Promise<ProviderStatus>;
  openLogin?(selection?: ProviderSelection): Promise<LoginLaunchResult>;
  test?(selection?: ProviderSelection): Promise<SmokeTestResult>;
  generate?(input: GenerateInput): AsyncIterable<GenerateEvent>;
  sanitize(value: unknown): PublicProviderOutput;
}

export interface PublicProviderSummary {
  id: string;
  label: string;
  kind: AiProviderKind;
  active: boolean;
  installed: boolean;
  status: ProviderStatusValue;
  authState: ProviderAuthState;
  smokeState: ProviderSmokeState;
  supportsTest: boolean;
  supportsLogin: boolean;
  canActivate: boolean;
  commandSource: ProviderCommandSource;
  commandSourceLabel: string;
  commandDisplay?: string;
  versionDisplay?: string;
  message: string;
  suggestedFix?: string;
  warnings: string[];
  capabilities: ProviderCapability[];
  routingTags: ProviderRoutingTag[];
  sanitizedDetails?: Record<string, string | number | boolean | null>;
  lastSmokeTest?: SmokeTestResult | null;
  checkedAt: string;
}

export type ActiveProviderSource = "ai_provider" | "llm_provider" | "default";

export interface PublicProviderRegistryResponse {
  activeProviderId: string;
  activeProviderSource: ActiveProviderSource;
  providers: PublicProviderSummary[];
  checkedAt: string;
  installedCount: number;
  missingCount: number;
  fallbackOrder: string[];
  observability: ProviderObservabilityEvent[];
}
