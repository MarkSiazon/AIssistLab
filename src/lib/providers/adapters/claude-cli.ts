import {
  getClaudeCliStatus,
  launchClaudeLogin,
  runClaudeCliPrompt,
  testClaudeCli,
  type ClaudeCliStatus,
} from "@/lib/rag/llm-config";
import {
  sanitizeLoginLaunchResult,
  sanitizeProviderText,
  sanitizeProviderValue,
  sanitizeSmokeTestResult,
} from "@/lib/providers/sanitize";
import { categorizeSmokeFailure } from "@/lib/providers/smoke-state";
import type {
  AiRuntimeProvider,
  GenerateEvent,
  GenerateInput,
  LoginLaunchResult,
  ProviderAuthState,
  ProviderCapability,
  ProviderCommandSource,
  ProviderDiscovery,
  ProviderDiscoveryOptions,
  ProviderSelection,
  ProviderSmokeState,
  ProviderStatus,
  ProviderStatusValue,
  SmokeTestResult,
} from "@/lib/providers/types";

const CLAUDE_CLI_CAPABILITIES: readonly ProviderCapability[] = [
  "headless_text",
  "local_only",
  "subscription_auth",
];

function mapClaudeCommandSource(
  status: ClaudeCliStatus,
): ProviderCommandSource {
  if (!status.installed) return "missing";
  switch (status.cliPathSource) {
    case "env":
      return "explicit";
    case "native-install":
      return "known_path";
    case "path":
    default:
      return "path";
  }
}

function mapClaudeAuthState(status: ClaudeCliStatus): ProviderAuthState {
  if (!status.installed) return "not_checked";
  if (!status.auth.checked) return "unknown";
  if (status.auth.loggedIn === true) return "signed_in";
  if (status.auth.loggedIn === false) return "not_signed_in";
  return "unknown";
}

function mapClaudeSmokeState(status: ClaudeCliStatus): ProviderSmokeState {
  const lastTest = status.lastCliSmokeTest;
  if (!lastTest || !lastTest.checked) return "not_run";
  if (
    lastTest.configFingerprint &&
    lastTest.configFingerprint !== status.selectedProfileFingerprint
  ) {
    return "stale";
  }
  if (lastTest.ok === true) return "passed";
  if (lastTest.ok === false) return "failed";
  return "not_run";
}

function mapClaudeStatusValue(
  status: ClaudeCliStatus,
  authState: ProviderAuthState,
): ProviderStatusValue {
  if (!status.installed) return "missing";
  if (!status.enabled) return "blocked";
  if (authState === "not_signed_in") return "needs_auth";
  if (authState === "signed_in") return "ready";
  return "installed";
}

export interface ClaudeCliAdapterDeps {
  getStatus?: (options?: { forceRefresh?: boolean }) => Promise<ClaudeCliStatus>;
  openLogin?: typeof launchClaudeLogin;
  runTest?: typeof testClaudeCli;
  runPrompt?: typeof runClaudeCliPrompt;
}

export function createClaudeCliAdapter(
  deps: ClaudeCliAdapterDeps = {},
): AiRuntimeProvider {
  const readClaudeStatus = deps.getStatus ?? getClaudeCliStatus;
  const openClaudeLogin = deps.openLogin ?? launchClaudeLogin;
  const runClaudeTest = deps.runTest ?? testClaudeCli;
  const runPrompt = deps.runPrompt ?? runClaudeCliPrompt;

  return {
    id: "claude_code_cli",
    label: "Claude Code CLI",
    kind: "agent_cli",
    capabilities: CLAUDE_CLI_CAPABILITIES,

    async discover(
      options?: ProviderDiscoveryOptions,
    ): Promise<ProviderDiscovery> {
      const claude = await readClaudeStatus({
        forceRefresh: options?.forceRefresh,
      });
      const commandSource = mapClaudeCommandSource(claude);
      const warnings: string[] = [];
      if (claude.installed && !claude.enabled) {
        warnings.push("Local Claude CLI mode is currently disabled in Settings.");
      }

      return {
        providerId: "claude_code_cli",
        installed: claude.installed,
        commandSource,
        commandDisplay: claude.installed ? "claude" : undefined,
        versionDisplay: claude.version
          ? sanitizeProviderText(claude.version)
          : undefined,
        warnings,
      };
    },

    async getStatus(
      options?: ProviderDiscoveryOptions,
    ): Promise<ProviderStatus> {
      const claude = await readClaudeStatus({
        forceRefresh: options?.forceRefresh,
      });
      const authState = mapClaudeAuthState(claude);
      const smokeState = mapClaudeSmokeState(claude);
      const statusValue = mapClaudeStatusValue(claude, authState);

      let message = "Claude CLI detected.";
      let suggestedFix: string | undefined;

      if (!claude.installed) {
        message = "Claude CLI was not found on PATH or in native install locations.";
        suggestedFix =
          "Install Claude Code CLI or set CLAUDE_CLI_PATH in Settings.";
      } else if (!claude.enabled) {
        message = "Claude CLI is installed, but local CLI mode is disabled.";
        suggestedFix =
          "Set ENABLE_LOCAL_CLAUDE_CLI=true in Settings to enable local Claude CLI.";
      } else if (authState === "not_signed_in") {
        message = "Claude CLI is installed, but the selected profile is not signed in.";
        suggestedFix = "Open Login, then run Test again.";
      } else if (authState === "signed_in") {
        message = claude.auth.method
          ? `Signed in (${claude.auth.method}) using ${claude.selectedProfile.label}.`
          : `Signed in using ${claude.selectedProfile.label}.`;
      } else {
        message = "Claude CLI is installed; authentication status could not be confirmed.";
        suggestedFix = "Run Open Login or Test CLI to verify local auth.";
      }

      return {
        providerId: "claude_code_cli",
        status: statusValue,
        authState,
        smokeState,
        message,
        suggestedFix,
        capabilities: [...CLAUDE_CLI_CAPABILITIES],
        sanitizedDetails: {
          enabled: claude.enabled,
          profileLabel: claude.selectedProfile.label,
          profileCount: claude.profiles.length,
          authMethod: claude.auth.method,
          loginHelperAvailable: claude.loginHelperAvailable,
        },
      };
    },

    async openLogin(selection?: ProviderSelection): Promise<LoginLaunchResult> {
      const result = await openClaudeLogin({
        profileId: selection?.profileId,
        manualConfigDir: selection?.manualConfigDir,
      });
      return sanitizeLoginLaunchResult({
        providerId: "claude_code_cli",
        launched: true,
        commandDisplay: result.loginCommand,
        message: "Opened local Claude login helper.",
      });
    },

    async test(selection?: ProviderSelection): Promise<SmokeTestResult> {
      const result = await runClaudeTest({
        profileId: selection?.profileId,
        manualConfigDir: selection?.manualConfigDir,
      });
      const ok = result.ok === true;
      const rawMessage = ok
        ? "Claude CLI smoke test passed."
        : result.error || "Claude CLI smoke test failed.";
      const classified = ok
        ? null
        : categorizeSmokeFailure({ rawOutput: rawMessage });

      return sanitizeSmokeTestResult({
        providerId: "claude_code_cli",
        ok,
        status: ok ? "passed" : (classified?.status ?? "failed"),
        errorCategory: ok ? undefined : (classified?.category ?? "unknown"),
        message: rawMessage,
        outputPreview: result.output ?? undefined,
        testedAt: new Date().toISOString(),
        configFingerprint: result.configFingerprint ?? "",
      });
    },

    async *generate(input: GenerateInput): AsyncIterable<GenerateEvent> {
      const response = await runPrompt(input.prompt, input.context);
      if (response) {
        yield { type: "text", text: response };
      }
    },

    sanitize(value: unknown) {
      return sanitizeProviderValue(value);
    },
  };
}
