import { stat } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import {
  fetchWithTimeout,
  getFreePort,
  waitForServerReady,
} from "../../lib/server-utils.mjs";
import {
  assertVisibleButtonsAccountedFor,
  assertVisibleLinksAccountedFor,
  chatReadinessLinkHrefs,
  markAppRouteLinksCovered,
  markButtonLocatorCovered,
  markVisibleButtonsCoveredByLabel,
  markVisibleLinksCoveredByHref,
} from "../assertions/dom-coverage.mjs";
import { trackBrowserIssues } from "../helpers/browser-issues.mjs";
import {
  buildMockChatStatusPayload,
  buildMockChatStreamBody,
} from "../mocks/chat.mjs";
import { buildMockClaudeCliStatusPayload } from "../mocks/claude.mjs";
import { assertNoUnsafe } from "../assertions/privacy.mjs";
import { assertRouteInteractionState } from "../assertions/interaction.mjs";
import {
  buildMockReleaseReadinessPayload,
  buildMockReleaseReadinessSection,
} from "../mocks/release.mjs";
import {
  fulfillAttachment,
  fulfillEventStream,
  fulfillJson,
} from "../helpers/route-fulfill.mjs";
import {
  installMockClipboard,
  readMockClipboardText,
} from "../helpers/browser-init.mjs";
import { buildMockIndexStatusPayload } from "../mocks/index.mjs";
import {
  buildMockDoctorReportPayload,
  buildMockRuntimeStatusPayload,
  buildMockSettingsEnvPayload,
} from "../mocks/settings.mjs";
import {
  buildMockExportSkillsPayload,
  buildMockSkillQualityPayload,
  buildMockSkillTemplatesPayload,
} from "../mocks/skills.mjs";
import { assertRouteSemanticState } from "../assertions/semantic.mjs";
import { assertRouteVisualState } from "../assertions/visual.mjs";
import {
  startNextServer,
  stopChildProcess,
} from "../helpers/server-process.mjs";

const root = process.cwd();
const demoWorkspace = path.join(root, "examples", "demo-workspace");
const buildIdPath = path.join(root, ".next", "BUILD_ID");
const routeNavigationTimeoutMs = 60000;
const productionDeviceBlockMessage =
  "Local device access is disabled in production mode.";
const productionCliBlockMessage =
  "Local Claude CLI is disabled in production mode.";

const localDeviceApiChecks = [
  [
    "/api/chat",
    {
      method: "POST",
      body: JSON.stringify({
        query: "Summarize release readiness from the indexed demo skills.",
      }),
    },
  ],
  ["/api/chat/status"],
  ["/api/index"],
  ["/api/index", { method: "POST" }],
  ["/api/release/readiness"],
  ["/api/settings"],
  ["/api/settings", { method: "POST", body: "{}" }],
  ["/api/settings/doctor"],
  ["/api/settings/runtime"],
  ["/api/settings/claude-project"],
  ["/api/settings/path-exists?path=."],
  ["/api/settings/browse?path=."],
  ["/api/settings/browse/search?q=demo"],
  ["/api/settings/native-folder"],
  ["/api/settings/providers"],
  ["/api/settings/providers/anthropic_api/status"],
  ["/api/settings/providers/anthropic_api/test", { method: "POST", body: "{}" }],
  ["/api/settings/providers/claude_code_cli/login", { method: "POST", body: "{}" }],
  ["/api/settings/providers/active", { method: "POST", body: "{}" }],
  ["/api/skills"],
  ["/api/skills", { method: "POST", body: "{}" }],
  ["/api/skills/templates"],
  ["/api/skills/validation"],
  ["/api/skills/browser-smoke-skill"],
  ["/api/skills/browser-smoke-skill", { method: "PUT", body: "{}" }],
  ["/api/skills/browser-smoke-skill", { method: "DELETE" }],
  ["/api/skills/browser-smoke-skill/restore", { method: "POST", body: "{}" }],
  ["/api/skills/guided/draft", { method: "POST", body: "{}" }],
  ["/api/skills/guided/feedback", { method: "POST", body: "{}" }],
  ["/api/skills/import/preview", { method: "POST", body: "{}" }],
  ["/api/skills/import/apply", { method: "POST", body: "{}" }],
  ["/api/export"],
  ["/api/export/zip?diagnostics=true"],
];
const localCliApiChecks = [
  ["/api/settings/claude-cli"],
  ["/api/settings/claude-cli", { method: "POST", body: "{}" }],
  ["/api/settings/claude-cli/profiles"],
  ["/api/settings/claude-cli/test", { method: "POST", body: "{}" }],
];
const pageChecks = [
  ["/", "Library Readiness"],
  ["/settings", "V1 Release Readiness"],
  ["/skills", "Library Readiness"],
  ["/chat", "Chat Readiness"],
  ["/export", "Export Skills"],
  ["/editor", "New Skill"],
  ["/editor/guided", "Guided Skill Builder"],
];
const visualViewports = [
  ["desktop", { width: 1366, height: 920 }],
  ["mobile", { width: 390, height: 844, isMobile: true }],
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function exists(filePath) {
  return Boolean(await stat(filePath).catch(() => null));
}

async function expectForbiddenLocalApi(
  baseUrl,
  pathName,
  expectedMessage,
  init = {},
) {
  const response = await fetchWithTimeout(`${baseUrl}${pathName}`, {
    ...init,
    headers: {
      host: new URL(baseUrl).host,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = text;
  }
  assert(response.status === 403, `${pathName} should be production-guarded.`);
  const serializedPayload = JSON.stringify(payload);
  assert(
    serializedPayload.includes(expectedMessage),
    `${pathName} should explain that local device access is disabled in production.`,
  );
  assertNoUnsafe(`${pathName} forbidden response`, serializedPayload);
}

async function runApiSmoke(baseUrl) {
  for (const [pathName, init] of localDeviceApiChecks) {
    await expectForbiddenLocalApi(
      baseUrl,
      pathName,
      productionDeviceBlockMessage,
      init,
    );
  }

  for (const [pathName, init] of localCliApiChecks) {
    await expectForbiddenLocalApi(
      baseUrl,
      pathName,
      productionCliBlockMessage,
      init,
    );
  }
}

async function expectPageText(page, baseUrl, route, text, viewportLabel = "desktop") {
  await page.goto(`${baseUrl}${route}`, {
    waitUntil: "networkidle",
    timeout: routeNavigationTimeoutMs,
  });
  await page.getByText(text, { exact: false }).first().waitFor({
    state: "visible",
    timeout: routeNavigationTimeoutMs,
  });
  await assertRouteVisualState(page, `${viewportLabel} ${route}`);
  await assertRouteSemanticState(page, `${viewportLabel} ${route}`);
  await assertRouteInteractionState(page, `${viewportLabel} ${route}`);
}

async function expectText(page, text, label = text) {
  await page.getByText(text, { exact: false }).first().waitFor({
    state: "visible",
    timeout: routeNavigationTimeoutMs,
  });
  assert(Boolean(label), "Expected text label must be non-empty");
}

async function expectTextHidden(page, text) {
  await page.getByText(text, { exact: false }).first().waitFor({
    state: "hidden",
    timeout: routeNavigationTimeoutMs,
  });
}

async function clickButton(page, name) {
  const button = page.getByRole("button", { name }).first();
  await button.waitFor({ state: "visible", timeout: routeNavigationTimeoutMs });
  assert(!(await button.isDisabled()), `Button is disabled: ${name}`);
  await markButtonLocatorCovered(button);
  await button.click();
}

async function expectManualQaItemStatus(item, expectedStatus) {
  await item
    .locator(".settings-manual-qa-item-status")
    .getByText(expectedStatus, { exact: true })
    .waitFor({ state: "visible", timeout: routeNavigationTimeoutMs });
}

async function setManualQaItemStatus(item, actionLabel, expectedStatus) {
  await clickButton(item, actionLabel);
  await expectManualQaItemStatus(item, expectedStatus);
}

async function waitForRecordedUrl(page, readLatestUrl, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < routeNavigationTimeoutMs) {
    const url = readLatestUrl();
    if (url) return url;
    await page.waitForTimeout(100);
  }

  throw new Error(`${label} was not requested. Current URL: ${page.url()}`);
}

async function waitForInputValue(locator, expectedValue, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < routeNavigationTimeoutMs) {
    const value = await locator.inputValue({ timeout: 1000 }).catch(() => "");
    if (value === expectedValue) return;
    await locator.page().waitForTimeout(100);
  }

  const actualValue = await locator.inputValue({ timeout: 1000 }).catch(
    () => "<unavailable>",
  );
  throw new Error(`${label}. Expected "${expectedValue}", received "${actualValue}".`);
}

async function assertCurrentRouteState(page, scope) {
  await assertRouteSemanticState(page, scope);
  await assertRouteInteractionState(page, scope);
}

async function markChatReadinessLinksCovered(locator) {
  await markVisibleLinksCoveredByHref(locator, chatReadinessLinkHrefs, {
    requireAll: false,
  });
}

async function assertCurrentRouteDomCoverage(page, scope, options = {}) {
  const {
    buttonLabels = [],
    linkLabels = [],
    linkHrefs = [],
    includeChatReadinessLinks = true,
  } = options;

  if (buttonLabels.length > 0) {
    await markVisibleButtonsCoveredByLabel(page, buttonLabels, {
      requireAll: false,
    });
  }
  await markAppRouteLinksCovered(page, linkLabels);
  if (linkHrefs.length > 0) {
    await markVisibleLinksCoveredByHref(page, linkHrefs, { requireAll: false });
  }
  if (includeChatReadinessLinks) await markChatReadinessLinksCovered(page);
  await assertVisibleButtonsAccountedFor(page, scope);
  await assertVisibleLinksAccountedFor(page, scope);
}

function mockChatStatusPayload() {
  return buildMockChatStatusPayload({
    suggestedQuestions: ["What should I test in production smoke?"],
  });
}

function mockSettingsEnvPayload() {
  return buildMockSettingsEnvPayload({
    activeRuntime: mockRuntimeStatusPayload(),
  });
}

function mockRuntimeStatusPayload() {
  return buildMockRuntimeStatusPayload();
}

function mockIndexStatusPayload() {
  return buildMockIndexStatusPayload();
}

function mockSkillQualityPayload() {
  return buildMockSkillQualityPayload();
}

function mockClaudeCliStatusPayload(lastCliSmokeTest = null) {
  return buildMockClaudeCliStatusPayload(lastCliSmokeTest, {
    provider: "anthropic_api",
    enabled: false,
    version: "production-smoke",
    selectedProfileFingerprint: "production-smoke-default-profile",
  });
}

function mockExportSkillsPayload() {
  return buildMockExportSkillsPayload();
}

function mockReleaseReadinessPayload() {
  return buildMockReleaseReadinessPayload({
    sections: [
      buildMockReleaseReadinessSection({
        id: "workspace",
        label: "Workspace",
        message: "Workspace path is valid.",
        actionLabel: "Open Settings",
        actionHref: "/settings",
      }),
      buildMockReleaseReadinessSection({
        id: "diagnostics",
        label: "Diagnostics",
        message: "Diagnostics export is available.",
        actionLabel: "Export Diagnostics",
        actionHref: "/export?diagnostics=true",
      }),
    ],
  });
}

function mockChatStreamBody() {
  return buildMockChatStreamBody({
    preview: "Production smoke citation preview.",
    textChunks: ["Production mock assistant response."],
  });
}

async function withMockedSkillTemplates(page, callback) {
  await page.route("**/api/skills/templates", async (route) => {
    await fulfillJson(route, buildMockSkillTemplatesPayload());
  });

  try {
    await callback();
  } finally {
    await page.unroute("**/api/skills/templates");
  }
}

async function runProductionEditorInteractionSmoke(page, baseUrl) {
  await withMockedSkillTemplates(page, async () => {
    await page.goto(`${baseUrl}/editor`, {
      waitUntil: "networkidle",
      timeout: routeNavigationTimeoutMs,
    });
    await expectText(page, "Template Gallery");
    const editorBody = page.getByLabel("Skill markdown body");
    await editorBody.fill("## Custom Draft\n\nKeep this until the user confirms.");
    await clickButton(page, /Use Workflow Skill template/i);
    await expectText(page, "Apply Workflow Skill template?");
    await assertCurrentRouteState(page, "production editor template confirmation");
    await assertCurrentRouteDomCoverage(page, "production editor template confirmation", {
      buttonLabels: [
        "Retry status",
        "Rebuild Index",
        "Cancel",
        "Reference Skill Capture stable reference material with clear lookup guidance.",
        "Workflow Skill Guide a repeated task from intake through verification.",
        "Learning And Rubric Skill Coach a user through learning with prompts and rubric feedback.",
        "Edit",
        "Keep draft",
        "Apply template",
        "Desktop Editor",
        "Mobile Preview",
        "Save",
      ],
    });
    await clickButton(page, "Keep draft");
    await expectTextHidden(page, "Apply Workflow Skill template?");

    await clickButton(page, /Use Reference Skill template/i);
    await expectText(page, "Apply Reference Skill template?");
    await clickButton(page, "Apply template");
    await editorBody.waitFor({ state: "visible", timeout: routeNavigationTimeoutMs });
    const body = await editorBody.inputValue();
    assert(
      body.includes("## Purpose"),
      "Production editor template apply did not populate the markdown body",
    );
    const previewTab = page.getByRole("tab", { name: "Mobile Preview" }).first();
    await previewTab.waitFor({ state: "visible", timeout: routeNavigationTimeoutMs });
    await previewTab.click();
    const editPanel = page.locator("#skill-editor-edit-panel").first();
    const previewPanel = page.locator("#skill-editor-preview-panel").first();
    await previewPanel.waitFor({ state: "visible", timeout: routeNavigationTimeoutMs });
    await previewPanel
      .getByText("Use this skill when the user needs reliable reference material.", {
        exact: false,
      })
      .first()
      .waitFor({ state: "visible", timeout: routeNavigationTimeoutMs });
    const editorTabState = await editPanel.evaluate((element) => {
      const textarea = element.querySelector("textarea");
      return {
        editHidden: element.hasAttribute("hidden"),
        editDisplay: getComputedStyle(element).display,
        textareaClientRects: textarea?.getClientRects().length ?? 0,
      };
    });
    assert(
      editorTabState.editHidden && editorTabState.editDisplay === "none",
      `Editor preview tab did not hide the edit panel: ${JSON.stringify(
        editorTabState,
      )}`,
    );
    assert(
      editorTabState.textareaClientRects === 0,
      "Editor preview tab should remove the edit textarea from layout",
    );
    await assertCurrentRouteState(page, "production editor preview tab");
    await assertCurrentRouteDomCoverage(page, "production editor preview tab", {
      buttonLabels: [
        "Retry status",
        "Rebuild Index",
        "Reference Skill Capture stable reference material with clear lookup guidance.",
        "Workflow Skill Guide a repeated task from intake through verification.",
        "Learning And Rubric Skill Coach a user through learning with prompts and rubric feedback.",
        "Edit",
        "Desktop Editor",
        "Mobile Preview",
        "Save",
      ],
    });
  });
}

async function runProductionGuidedInteractionSmoke(page, baseUrl) {
  await withMockedSkillTemplates(page, async () => {
    await page.goto(`${baseUrl}/editor/guided`, {
      waitUntil: "networkidle",
      timeout: routeNavigationTimeoutMs,
    });
    await expectText(page, "Guided Skill Builder");
    const purpose = page.locator("#guided-purpose");
    await purpose.waitFor({ state: "visible", timeout: routeNavigationTimeoutMs });
    await purpose.fill("Temporary production smoke draft.");
    await clickButton(page, "Clear draft");
    await expectText(page, "This clears the guided draft from this browser tab.");
    await assertCurrentRouteState(page, "production guided clear confirmation");
    await assertCurrentRouteDomCoverage(page, "production guided clear confirmation", {
      buttonLabels: [
        "Retry status",
        "Rebuild Index",
        "1 Purpose",
        "2 Examples",
        "3 Boundaries",
        "4 Review",
        "Start",
        "Back",
        "Next",
        "Clear draft",
        "Cancel",
        "Clear draft now",
        "Template selected READY Learning And Rubric Skill",
        "Purpose is concrete READY Task and outcome are named.",
        "Audience named NEEDS DETAIL Describe who will use this skill.",
        "Trigger examples NEEDS DETAIL Add at least one realistic user prompt.",
        "Success criteria NEEDS DETAIL Add at least one measurable quality bar.",
        "Required inputs OPTIONAL List inputs when the skill depends on source material.",
        "Boundaries OPTIONAL Add safety or scope limits for higher-quality drafts.",
        "Rubric feedback NOT RUN Run Review Draft before final editing when possible.",
      ],
    });
    await clickButton(page, "Cancel");
    await expectTextHidden(page, "This clears the guided draft from this browser tab.");
    assert(
      (await purpose.inputValue()) === "Temporary production smoke draft.",
      "Production guided clear cancel did not preserve the draft",
    );
  });
}

async function runProductionChatInteractionSmoke(page, baseUrl) {
  await installMockClipboard(page);
  await page.route("**/api/chat/status", async (route) => {
    await fulfillJson(route, mockChatStatusPayload());
  });
  await page.route("**/api/chat", async (route) => {
    await fulfillEventStream(route, mockChatStreamBody());
  });

  try {
    await page.goto(`${baseUrl}/chat`, {
      waitUntil: "networkidle",
      timeout: routeNavigationTimeoutMs,
    });
    await expectText(page, "Ready");
    await expectText(page, "Send boundary");
    await expectText(page, "Provider calls happen only when you send a message.");
    await page.locator("textarea").fill("Mock production chat request");
    await clickButton(page, "Send");
    await expectText(page, "Production mock assistant response.");
    await clickButton(page, /Show citation preview/i);
    await expectText(page, "Production smoke citation preview.");
    await assertCurrentRouteState(page, "production chat expanded citation");
    await assertCurrentRouteDomCoverage(page, "production chat expanded citation", {
      buttonLabels: [
        "Retry status",
        "Send",
        "Clear",
        "Copy",
        "Copy assistant message",
        "Hide citation preview",
        "Rebuild Index",
      ],
      linkLabels: ["Open source skill"],
    });
    await clickButton(page, /Hide citation preview/i);
    await expectTextHidden(page, "Production smoke citation preview.");
    await assertCurrentRouteState(page, "production chat collapsed citation");
    await assertCurrentRouteDomCoverage(page, "production chat collapsed citation", {
      buttonLabels: [
        "Retry status",
        "Send",
        "Clear",
        "Copy",
        "Copy assistant message",
        "Show citation preview",
        "Rebuild Index",
      ],
    });
    await clickButton(page, "Copy assistant message");
    await expectText(page, "Copied");
    const copiedText = await readMockClipboardText(page);
    assert(
      copiedText === "Production mock assistant response.",
      "Production chat copy did not write the assistant message text",
    );
  } finally {
    await page.unroute("**/api/chat/status");
    await page.unroute("**/api/chat");
  }
}

async function runProductionInteractionSmoke(page, baseUrl) {
  await runProductionEditorInteractionSmoke(page, baseUrl);
  await runProductionGuidedInteractionSmoke(page, baseUrl);
  await runProductionChatInteractionSmoke(page, baseUrl);
}

async function runProductionSettingsInteractionSmoke(page, baseUrl) {
  let settingsSaveCount = 0;
  let indexRebuildCount = 0;
  let cliTestResult = null;
  const pickerWorkspacePath = "C:\\ProductionSmoke";
  const pickerChildPath = `${pickerWorkspacePath}\\skills`;

  await page.route("**/api/settings/runtime", async (route) => {
    await fulfillJson(route, mockRuntimeStatusPayload());
  });
  await page.route("**/api/chat/status", async (route) => {
    await fulfillJson(route, mockChatStatusPayload());
  });
  await page.route("**/api/index", async (route) => {
    if (route.request().method() === "POST") indexRebuildCount += 1;
    await fulfillJson(route, mockIndexStatusPayload());
  });
  await page.route("**/api/settings/doctor", async (route) => {
    await fulfillJson(route, buildMockDoctorReportPayload());
  });
  await page.route("**/api/settings/path-exists**", async (route) => {
    await fulfillJson(route, { exists: true, isDirectory: true });
  });
  await page.route("**/api/settings/browse**", async (route) => {
    const requestedPath =
      new URL(route.request().url()).searchParams.get("path") ?? "";

    if (!requestedPath) {
      await fulfillJson(route, {
        path: "",
        parent: null,
        label: "This PC",
        entries: [
          { name: "ProductionSmoke", fullPath: pickerWorkspacePath, type: "dir" },
        ],
        isRoot: true,
      });
      return;
    }

    if (requestedPath.toLowerCase() === pickerWorkspacePath.toLowerCase()) {
      await fulfillJson(route, {
        path: pickerWorkspacePath,
        parent: "C:\\",
        label: "ProductionSmoke",
        entries: [{ name: "skills", fullPath: pickerChildPath, type: "dir" }],
        isRoot: false,
      });
      return;
    }

    await fulfillJson(route, {
      path: requestedPath,
      parent: pickerWorkspacePath,
      label: "skills",
      entries: [],
      isRoot: false,
    });
  });
  await page.route("**/api/skills/validation", async (route) => {
    await fulfillJson(route, mockSkillQualityPayload());
  });
  await page.route("**/api/release/readiness", async (route) => {
    await fulfillJson(route, mockReleaseReadinessPayload());
  });
  await page.route("**/api/settings/claude-cli**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;

    if (pathname === "/api/settings/claude-cli/test") {
      cliTestResult = {
        checked: true,
        ok: true,
        output: "OK",
        error: null,
        provider: "anthropic_api",
        profileId: "default",
        configFingerprint: "production-smoke-default-profile",
      };
      await fulfillJson(route, cliTestResult);
      return;
    }

    if (pathname === "/api/settings/claude-cli" && request.method() === "POST") {
      await fulfillJson(route, { loginCommand: "claude auth login" });
      return;
    }

    await fulfillJson(route, mockClaudeCliStatusPayload(cliTestResult));
  });
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "POST") {
      settingsSaveCount += 1;
      await fulfillJson(route, mockSettingsEnvPayload());
      return;
    }

    await fulfillJson(route, mockSettingsEnvPayload());
  });

  try {
    await page.goto(`${baseUrl}/settings`, {
      waitUntil: "networkidle",
      timeout: routeNavigationTimeoutMs,
    });
    await expectText(page, "V1 Release Readiness");
    await expectText(page, "First Run Checklist");
    await expectText(page, "Workspace path valid");
    await expectText(page, "Claude/API auth tested");
    await expectText(page, "Data Boundary");
    await expectText(page, "Provider context is sent only when you send a chat message.");
    await expectText(page, "Diagnostics omit API keys");
    await expectText(page, "Manual QA Evidence");
    await assertCurrentRouteState(page, "production settings ready state");
    await assertCurrentRouteDomCoverage(page, "production settings ready state", {
      buttonLabels: [
        "Refresh",
        "Detect All",
        "Add Fallback",
        "Save Fallback Order",
        "Up",
        "Down",
        "Remove",
        "Dismiss",
        "Import .env file",
        "Config Fields",
        "Raw .env Editor",
        "Use typed",
        "Choose folder",
        "Browse app",
        "Open Login",
        "Test CLI",
        "Save Provider",
        "Save Current",
        "Show",
        "+ Add",
        "Open Export",
        "Export Diagnostics",
        "Export",
        "Rebuild Index",
        "Save",
        "Open Chat",
        "Mark Passed",
        "Needs Fix",
        "Mark Skipped",
        "Reset",
      ],
      linkLabels: ["Open Settings"],
    });

    await clickButton(page, "Refresh");
    await expectText(page, "Setup is ready.");
    await assertCurrentRouteState(page, "production settings refreshed state");
    await assertCurrentRouteDomCoverage(page, "production settings refreshed state", {
      buttonLabels: [
        "Refresh",
        "Detect All",
        "Add Fallback",
        "Save Fallback Order",
        "Up",
        "Down",
        "Remove",
        "Dismiss",
        "Import .env file",
        "Config Fields",
        "Raw .env Editor",
        "Use typed",
        "Choose folder",
        "Browse app",
        "Open Login",
        "Test CLI",
        "Save Provider",
        "Save Current",
        "Show",
        "+ Add",
        "Open Export",
        "Export Diagnostics",
        "Export",
        "Rebuild Index",
        "Save",
        "Open Chat",
        "Mark Passed",
        "Needs Fix",
        "Mark Skipped",
        "Reset",
      ],
      linkLabels: ["Open Settings"],
    });

    const workspaceInput = page.locator("#settings-workspace-root");
    await workspaceInput.waitFor({
      state: "visible",
      timeout: routeNavigationTimeoutMs,
    });
    await workspaceInput.fill(pickerWorkspacePath);
    await clickButton(page, "Browse app");
    await expectText(page, "Choose a local folder path", "production path picker");
    const pathPickerDialog = page.getByRole("dialog").first();
    await pathPickerDialog.waitFor({
      state: "visible",
      timeout: routeNavigationTimeoutMs,
    });
    const pathPickerAddressInput = pathPickerDialog.getByRole("textbox", {
      name: "Folder path",
    });
    await waitForInputValue(
      pathPickerAddressInput,
      pickerWorkspacePath,
      "Production path picker did not open at the typed workspace path",
    );
    await clickButton(pathPickerDialog, "skills");
    await waitForInputValue(
      pathPickerAddressInput,
      pickerChildPath,
      "Production path picker did not navigate to the selected child folder",
    );
    await clickButton(pathPickerDialog, "Select folder");
    await waitForInputValue(
      workspaceInput,
      pickerChildPath,
      "Production path picker did not apply the selected folder to Settings",
    );
    await expectText(
      page,
      "Path selected. Save Settings to persist this value.",
      "production path picker selected notice",
    );

    const manualQaPanel = page.locator(".settings-manual-qa-panel").first();
    await manualQaPanel.waitFor({
      state: "visible",
      timeout: routeNavigationTimeoutMs,
    });
    const manualQaItems = manualQaPanel.locator(".settings-manual-qa-item");
    const nativePickerQaItem = manualQaItems.nth(0);
    const openLoginQaItem = manualQaItems.nth(1);
    const accountChatQaItem = manualQaItems.nth(2);
    await nativePickerQaItem.waitFor({
      state: "visible",
      timeout: routeNavigationTimeoutMs,
    });
    await setManualQaItemStatus(nativePickerQaItem, "Mark Passed", "Passed");
    await setManualQaItemStatus(openLoginQaItem, "Needs Fix", "Needs fix");
    await setManualQaItemStatus(accountChatQaItem, "Mark Skipped", "Skipped");

    await page.reload({ waitUntil: "networkidle", timeout: routeNavigationTimeoutMs });
    const reloadedManualQaPanel = page
      .locator(".settings-manual-qa-panel")
      .first();
    await reloadedManualQaPanel.waitFor({
      state: "visible",
      timeout: routeNavigationTimeoutMs,
    });
    const reloadedManualQaItems = reloadedManualQaPanel.locator(
      ".settings-manual-qa-item",
    );
    await expectManualQaItemStatus(reloadedManualQaItems.nth(0), "Passed");
    await expectManualQaItemStatus(reloadedManualQaItems.nth(1), "Needs fix");
    await expectManualQaItemStatus(reloadedManualQaItems.nth(2), "Skipped");
    await setManualQaItemStatus(reloadedManualQaItems.nth(0), "Reset", "Pending");
    await setManualQaItemStatus(reloadedManualQaItems.nth(1), "Reset", "Pending");
    await setManualQaItemStatus(reloadedManualQaItems.nth(2), "Reset", "Pending");

    const ragIndexLabel = page.getByText("RAG Index", { exact: true }).first();
    await ragIndexLabel.waitFor({
      state: "visible",
      timeout: routeNavigationTimeoutMs,
    });
    const ragIndexButton = ragIndexLabel
      .locator(
        "xpath=ancestor::div[.//button[normalize-space()='Rebuild Index']][1]//button[normalize-space()='Rebuild Index']",
      )
      .first();
    await ragIndexButton.waitFor({
      state: "visible",
      timeout: routeNavigationTimeoutMs,
    });
    assert(
      !(await ragIndexButton.isDisabled()),
      "Production settings RAG Index rebuild button is disabled",
    );
    await ragIndexButton.click();
    await waitForRecordedUrl(
      page,
      () => (indexRebuildCount > 0 ? "index rebuilt" : ""),
      "Production settings rebuild index action",
    );
    await expectText(page, "Index ready: 1 skill, 2 chunks.");

    await clickButton(page, /^Save settings( changes)?$/i);
    await waitForRecordedUrl(
      page,
      () => (settingsSaveCount > 0 ? "settings saved" : ""),
      "Production settings save action",
    );
    await expectText(page, "Saved and applied to this server session.");
    await assertCurrentRouteState(page, "production settings saved state");
    await assertCurrentRouteDomCoverage(page, "production settings saved state", {
      buttonLabels: [
        "Refresh",
        "Detect All",
        "Add Fallback",
        "Save Fallback Order",
        "Up",
        "Down",
        "Remove",
        "Dismiss",
        "Import .env file",
        "Config Fields",
        "Raw .env Editor",
        "Use typed",
        "Choose folder",
        "Browse app",
        "Open Login",
        "Test CLI",
        "Save Provider",
        "Save Current",
        "Show",
        "+ Add",
        "Open Export",
        "Export Diagnostics",
        "Export",
        "Rebuild Index",
        "Save",
        "Open Chat",
        "Mark Passed",
        "Needs Fix",
        "Mark Skipped",
        "Reset",
      ],
      linkLabels: ["Open Settings"],
    });
  } finally {
    await page.unroute("**/api/settings/runtime");
    await page.unroute("**/api/chat/status");
    await page.unroute("**/api/index");
    await page.unroute("**/api/settings/doctor");
    await page.unroute("**/api/settings/path-exists**");
    await page.unroute("**/api/settings/browse**");
    await page.unroute("**/api/skills/validation");
    await page.unroute("**/api/release/readiness");
    await page.unroute("**/api/settings/claude-cli**");
    await page.unroute("**/api/settings");
  }
}

async function runProductionExportInteractionSmoke(page, baseUrl) {
  const requestedZipUrls = [];
  const requestedSkillUrls = [];
  await page.route("**/api/skills", async (route) => {
    await fulfillJson(route, mockExportSkillsPayload());
  });
  await page.route("**/api/release/readiness", async (route) => {
    await fulfillJson(route, mockReleaseReadinessPayload());
  });
  await page.route("**/api/export/zip**", async (route) => {
    requestedZipUrls.push(route.request().url());
    await fulfillAttachment(route, {
      contentType: "application/zip",
      filename: "production-smoke.zip",
      body: "production smoke zip",
    });
  });
  await page.route("**/api/export?**", async (route) => {
    requestedSkillUrls.push(route.request().url());
    await fulfillAttachment(route, {
      contentType: "text/markdown",
      filename: "release-readiness-smoke.md",
      body: "# Production Smoke Skill\n",
    });
  });

  try {
    await page.goto(`${baseUrl}/export`, {
      waitUntil: "networkidle",
      timeout: routeNavigationTimeoutMs,
    });
    await expectText(page, "Diagnostics export is available.");
    await expectText(page, "Diagnostics bundle excludes");
    await expectText(page, "API keys and bearer tokens");
    await expectText(page, "Raw provider output");
    await expectText(page, "release-readiness-smoke.md");
    await expectText(page, "0 of 1 selected");
    await clickButton(page, "Select all");
    await expectText(page, "1 of 1 selected");
    await assertCurrentRouteState(page, "production export selected skill");
    await assertCurrentRouteDomCoverage(page, "production export selected skill", {
      buttonLabels: [
        "Retry status",
        "Rebuild Index",
        "Select all",
        "Clear",
        "Download All + Diagnostics",
        "Export Diagnostics",
        "Download Selected + Diagnostics (1)",
        "Download .md",
        "Download 1 selected skills with diagnostics",
        "Download release-readiness-smoke as Markdown",
      ],
      linkLabels: ["Review Settings"],
    });
    await clickButton(page, "Clear");
    await expectText(page, "0 of 1 selected");

    const skillCheckbox = page
      .getByRole("checkbox", { name: "Select release-readiness-smoke for export" })
      .first();
    await skillCheckbox.waitFor({
      state: "visible",
      timeout: routeNavigationTimeoutMs,
    });
    await skillCheckbox.check();
    await expectText(page, "1 of 1 selected");
    const includeDiagnostics = page
      .getByRole("checkbox", { name: "Include diagnostics in export bundle" })
      .first();
    assert(
      await includeDiagnostics.isChecked(),
      "Production export diagnostics toggle should default to checked",
    );

    await clickButton(page, "Download 1 selected skills with diagnostics");
    const selectedZipUrl = await waitForRecordedUrl(
      page,
      () => requestedZipUrls.at(-1),
      "Production export selected ZIP URL",
    );
    assert(
      selectedZipUrl.includes("skill=release-readiness-smoke") &&
        selectedZipUrl.includes("diagnostics=true"),
      `Production export selected ZIP URL was wrong: ${selectedZipUrl}`,
    );

    await page.goto(`${baseUrl}/export`, {
      waitUntil: "networkidle",
      timeout: routeNavigationTimeoutMs,
    });
    await clickButton(page, "Download release-readiness-smoke as Markdown");
    const skillUrl = await waitForRecordedUrl(
      page,
      () => requestedSkillUrls.at(-1),
      "Production export single-skill URL",
    );
    assert(
      skillUrl.includes("skill=release-readiness-smoke"),
      `Production export single-skill URL was wrong: ${skillUrl}`,
    );
  } finally {
    await page.unroute("**/api/skills");
    await page.unroute("**/api/release/readiness");
    await page.unroute("**/api/export/zip**");
    await page.unroute("**/api/export?**");
  }
}

async function runBrowserSmoke(baseUrl) {
  const browser = await chromium.launch({
    headless: process.env.SMOKE_HEADLESS !== "false",
  });
  try {
    for (const [viewportLabel, viewport] of visualViewports) {
      const page = await browser.newPage({ viewport });
      page.setDefaultNavigationTimeout(routeNavigationTimeoutMs);
      page.setDefaultTimeout(routeNavigationTimeoutMs);
      const browserIssues = [];
      trackBrowserIssues(page, browserIssues, {
        ignoreConsoleError: (text) =>
          /Failed to load resource: .*status of 403/.test(text),
      });

      try {
        for (const [route, text] of pageChecks) {
          await expectPageText(page, baseUrl, route, text, viewportLabel);
        }
        if (viewportLabel === "desktop") {
          await runProductionInteractionSmoke(page, baseUrl);
          await runProductionSettingsInteractionSmoke(page, baseUrl);
          await runProductionExportInteractionSmoke(page, baseUrl);
        }
        assert(
          browserIssues.length === 0,
          `Production browser issues (${viewportLabel}):\n${browserIssues.join(
            "\n",
          )}`,
        );
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}

async function main() {
  assert(await exists(buildIdPath), "Production build missing. Run npm run build first.");
  assert(await exists(demoWorkspace), "examples/demo-workspace was not found.");

  const port = Number(process.env.SMOKE_PORT) || (await getFreePort());
  const baseUrl = `http://127.0.0.1:${port}`;
  const { child, logs } = startNextServer({
    root,
    mode: "start",
    port,
    env: {
      ...process.env,
      WORKSPACE_ROOT: demoWorkspace,
      SKILLS_DIR: ".claude/skills",
      NEXT_PUBLIC_APP_TITLE: "Skill Workshop RAG",
      LLM_PROVIDER: "anthropic_api",
      ENABLE_LOCAL_CLAUDE_CLI: "false",
      CLAUDE_CLI_PATH: "auto",
      CLAUDE_LOGIN_COMMAND: "auto",
      CLAUDE_CONFIG_DIR: "",
      ANTHROPIC_API_KEY: "",
    },
  });

  try {
    await waitForServerReady({
      baseUrl,
      child,
      logs,
      serverName: "production server",
    });
    await runApiSmoke(baseUrl);
    await runBrowserSmoke(baseUrl);
    console.log(`Production smoke passed at ${baseUrl}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error("\nRecent server output:");
    console.error(logs.join("\n"));
    process.exitCode = 1;
  } finally {
    await stopChildProcess(child);
  }
}

await main();
