import assert from "node:assert/strict";
import {
  buildVisibleLaunchCommand,
  buildClaudePromptArgs,
  cleanCliFailure,
  resolveSpawnInvocation,
  runProcess,
  sanitizeCliOutput,
} from "./claude-cli-process";

assert.deepEqual(buildClaudePromptArgs("Reply OK"), [
  "-p",
  "Reply OK",
  "--safe-mode",
  "--tools",
  "",
  "--no-session-persistence",
  "--max-turns",
  "1",
  "--output-format",
  "text",
]);

assert.deepEqual(buildClaudePromptArgs("Reply OK", "Use concise answers.").slice(-2), [
  "--system-prompt",
  "Use concise answers.",
]);

assert.equal(
  cleanCliFailure({
    code: 2,
    stdout: "",
    stderr: "failed",
    timedOut: false,
  }),
  "failed",
);

assert.equal(sanitizeCliOutput("plain output"), "plain output");

assert.deepEqual(
  buildVisibleLaunchCommand("C:\\Program Files\\Claude\\claude.exe", ["auth", "login"], "win32"),
  {
    command: "cmd.exe",
    args: [
      "/d",
      "/s",
      "/c",
      'start "Claude Login" "C:\\Program Files\\Claude\\claude.exe" "auth" "login"',
    ],
  },
);

assert.deepEqual(buildVisibleLaunchCommand("claude", ["auth", "login"], "linux"), {
  command: "claude",
  args: ["auth", "login"],
});

assert.throws(
  () => buildVisibleLaunchCommand("claude & echo bad", [], "win32"),
  /unsupported shell characters/i,
);
assert.throws(
  () => buildVisibleLaunchCommand("claude", ["auth", "login & echo bad"], "win32"),
  /unsupported shell characters/i,
);

assert.deepEqual(
  resolveSpawnInvocation("C:\\Users\\Alice\\cursor-agent.ps1", ["--print", "a & b\nline2"], "linux"),
  {
    command: "C:\\Users\\Alice\\cursor-agent.ps1",
    args: ["--print", "a & b\nline2"],
  },
);

assert.deepEqual(
  resolveSpawnInvocation("C:\\Tools\\claude.exe", ["--version"], "win32"),
  {
    command: "C:\\Tools\\claude.exe",
    args: ["--version"],
  },
);

assert.deepEqual(
  resolveSpawnInvocation(
    "C:\\Users\\Alice\\AppData\\Local\\cursor-agent\\cursor-agent.ps1",
    ["--print", "--mode", "ask", "Prompt with & % and\nnewline"],
    "win32",
  ),
  {
    command: "powershell.exe",
    args: [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\Users\\Alice\\AppData\\Local\\cursor-agent\\cursor-agent.ps1",
      "--print",
      "--mode",
      "ask",
      "Prompt with & % and\nnewline",
    ],
  },
);

assert.deepEqual(
  resolveSpawnInvocation("C:\\Tools\\codex.cmd", ["--version"], "win32"),
  {
    command: "cmd.exe",
    args: ["/d", "/s", "/c", '""C:\\Tools\\codex.cmd" "--version""'],
    windowsVerbatimArguments: true,
  },
);

assert.throws(
  () => resolveSpawnInvocation("C:\\Tools\\codex.cmd", ["--prompt", "bad & arg"], "win32"),
  /unsupported shell characters/i,
);

async function runProcessEdgeChecks() {
  if (process.platform === "win32") {
    const unsafeBatchResult = await runProcess("C:\\Tools\\codex.cmd", ["bad & arg"]);
    assert.equal(unsafeBatchResult.code, null);
    assert.equal(unsafeBatchResult.timedOut, false);
    assert.match(unsafeBatchResult.error ?? "", /unsupported shell characters/i);
  }
  const missingResult = await runProcess("definitely-missing-cli-binary-for-test-xyz", ["--version"], {
    timeoutMs: 2_000,
  });
  assert.equal(missingResult.code, null);
  assert.equal(missingResult.timedOut, false);
  assert.ok((missingResult.error ?? "").length > 0);
  console.log("Claude CLI process helper tests passed");
}

runProcessEdgeChecks().catch((err) => {
  console.error(err);
  process.exit(1);
});
