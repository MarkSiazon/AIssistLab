# Adapter Backlog

Adapters should be added progressively. The first provider in each tier should prove one reusable pattern before adding more providers of that kind.

## Tier 1: First Multi-Provider CLI Adapters

### Claude Code

- Command: `claude`
- Smoke test: `claude -p "Reply exactly: OK"` with safe flags already proven in v1.
- Auth: local Claude subscription profile or API key.
- Current status: reference implementation.
- Main risk: API-key env precedence can bypass subscription auth.
- Implementation note: keep the existing Claude privacy model and profile hashing.

### Gemini CLI

- Command: `gemini`
- Smoke test candidate: `gemini -p "Reply exactly: OK" --output-format json`
- Auth: validate current Google/Gemini CLI auth mode before implementation.
- Current status: installed on this development machine.
- Main risk: tool permissions and sandbox behavior may differ by install mode.
- Source: [Gemini headless mode](https://google-gemini.github.io/gemini-cli/docs/cli/headless.html)

### Codex CLI

- Command: `codex`
- Smoke test candidate: `codex exec "Reply exactly: OK"`
- Auth: validate current Codex CLI login/API behavior before implementation.
- Current status: installed on this development machine.
- Main risk: agentic execution and sandbox behavior need strict no-write smoke settings.
- Source: [Codex exec reference](https://developers.openai.com/codex/cli/reference#codex-exec)

### Kiro CLI

- Command candidates: `kiro-cli`, `kiro`
- Smoke test candidate: `kiro-cli chat --no-interactive "Reply exactly: OK"`
- Auth: `KIRO_API_KEY` for documented headless mode.
- Current status: `kiro` found locally, `kiro-cli` not found locally.
- Main risk: documented command name differs from local PATH command; adapter must validate command shape.
- Source: [Kiro headless mode](https://kiro.dev/docs/cli/headless/)

### GitHub Copilot CLI

- Command candidates: `copilot`, `gh copilot`
- Smoke test: research current programmatic command shape before implementation.
- Auth: `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, keychain, or GitHub CLI token fallback.
- Current status: `copilot` and `gh` found locally.
- Main risk: Copilot CLI may be more task/agent oriented than a simple text generator.
- Source: [Copilot CLI reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference), [auth docs](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli)

### Qwen Code

- Command: `qwen`
- Smoke test candidate: `qwen -p "Reply exactly: OK" --output-format json`
- Auth: validate local Qwen/provider auth mode before implementation.
- Current status: installed on this development machine.
- Main risk: auto-approval flags must not be used in smoke tests.
- Source: [Qwen headless mode](https://qwenlm.github.io/qwen-code-docs/en/users/features/headless/)

## Tier 2: Optional Local And Open-Source Adapters

### OpenCode

- Command: `opencode`
- Smoke test: `opencode run --format json "Reply exactly: OK"`
- Auth: provider configuration inside OpenCode.
- Current status: implemented (`opencode_cli`) with bounded NDJSON event parser and localhost-only production gate (`production_rejected`); not found on PATH locally.
- Main risk: output is raw event JSON only with `--format json`; adapter needs parser.
- Source: [OpenCode CLI docs](https://open-code.ai/en/docs/cli)

### Aider

- Command: `aider`
- Smoke test: `aider --message "Reply exactly: OK" --no-auto-commits --dry-run --no-git`
- Auth: provider keys or Aider config.
- Current status: implemented (`aider_cli`) with no-write dry-run guard, `permission_required` prompt mapping, and localhost-only production gate (`production_rejected`); not found on PATH locally.
- Main risk: Aider is optimized for file editing, so no-write smoke tests need careful flags.
- Source: [Aider scripting docs](https://aider.chat/docs/scripting.html)

### Ollama

- Command/API: `ollama`, local HTTP API.
- Smoke test candidate: HTTP generate call to configured local model.
- Auth: local model availability, optional sign-in for some flows.
- Current status: not found on PATH locally.
- Main risk: no model may be installed or loaded.
- Source: [Ollama CLI docs](https://docs.ollama.com/cli), [Ollama API docs](https://docs.ollama.com/api/introduction)

### LM Studio

- Command/API: `lms`, local HTTP API.
- Smoke test candidate: local API call after server status check.
- Auth: local model/server readiness; optional login for hub/publish flows.
- Current status: `lms` not found on PATH locally.
- Main risk: the GUI may need to run once before CLI works; local server may not be started.
- Source: [LM Studio CLI docs](https://lmstudio.ai/docs/cli), [developer docs](https://lmstudio.ai/docs/developer)

## Tier 3: Research And Gateway Adapters

### Cursor Agent

- Command: `cursor-agent`
- Smoke test: `cursor-agent --print --mode ask --output-format json "Reply exactly: OK"` (guarded by `assertSafeCursorAgentArgs` forbidding `-f`/`--force`/`--yolo`/`--approve-mcps`/`--trust`/`--auto-review`)
- Auth: `cursor-agent login` subscription auth or local `CURSOR_API_KEY` (`GROK_BUILD_API_KEY` stripped in sanitized env)
- Current status: implemented (`cursor_agent_cli`) with Windows `%LOCALAPPDATA%\cursor-agent` + POSIX `~/.local/bin/cursor-agent` discovery, bounded JSON/NDJSON parser, and localhost-only production gate (`production_rejected`); installed on this development machine (`2026.12.02-8b70b6c`).
- Main risk: headless `--print` mode enables tools by default unless explicitly pinned to `--mode ask` / `--mode plan`.
- Source: [Cursor CLI overview](https://cursor.com/docs/cli/overview), [Cursor CLI product page](https://cursor.com/cli)

### Continue CLI

- Command: `cn`
- Smoke test: `cn -p "Reply exactly: OK" --readonly --format json` (guarded by `assertSafeContinueArgs` forbidding `--auto` and `--allow`)
- Auth: `cn login` or `CONTINUE_API_KEY`
- Current status: implemented (`continue_cli`) with read-only headless JSON guard and localhost-only production gate (`production_rejected`); not found on PATH locally.
- Main risk: headless mode requires `--readonly` to block write tools cleanly.
- Source: [Continue CLI guide](https://docs.continue.dev/guides/cli), [Continue CLI quickstart](https://docs.continue.dev/cli/quickstart)

### Goose

- Command: `goose`
- Smoke test: `goose run --no-session --output-format json --text "Reply exactly: OK"` with `GOOSE_MODE=chat` forced in child env (guarded by `assertSafeGooseArgs` forbidding `--with-extension`, `--with-builtin`, `--with-remote-extension`, and `--auto`)
- Auth: `goose configure`
- Current status: implemented (`goose_cli`) with `GOOSE_MODE=chat` read-only isolation, `--no-session` ephemeral execution, and localhost-only production gate (`production_rejected`); not found on PATH locally.
- Main risk: default non-chat permission modes allow file/shell tool execution unless `GOOSE_MODE=chat` is enforced.
- Source: [Goose documentation](https://block.github.io/goose/)

### Cline

- Command: `cline`
- Smoke test: `cline --plan --json --auto-approve false "Reply exactly: OK"` (guarded by `assertSafeClineArgs` forbidding `-y`, `--yolo`, and non-false `--auto-approve`)
- Auth: `cline auth`
- Current status: implemented (`cline_cli`) with `--plan --json --auto-approve false` read-only guard, `run_result` JSON envelope parsing, and localhost-only production gate (`production_rejected`); not found on PATH locally.
- Main risk: omitting `--plan` or passing `-y` enters Act/YOLO mode.
- Source: [Cline CLI docs](https://docs.cline.bot/)

### OpenRouter Gateway

- Adapter kind: `api_gateway`.
- Command/API: OpenAI-compatible HTTP endpoint.
- Auth: API key.
- Smoke test: low-cost configured model call after explicit user action.
- Main risk: hosted spend and data policy need clear UI labels.
- Source: [OpenRouter quickstart](https://openrouter.ai/docs/quickstart)

### LiteLLM Gateway

- Adapter kind: `api_gateway`.
- Command/API: self-hosted proxy or SDK.
- Auth: proxy keys and upstream provider keys.
- Smoke test: gateway health plus configured model call.
- Main risk: virtual key and upstream key presence must not be exposed.
- Source: [LiteLLM GitHub](https://github.com/BerriAI/litellm)

## Backlog Acceptance Criteria

Each adapter is ready for implementation only when:

- Official docs or current `--help` output confirm the command shape.
- A no-write or read-only smoke test is defined.
- Auth readiness can be checked without exposing identity.
- Sanitizer tests cover stdout, stderr, thrown errors, env values, and config/profile displays.
- Local-only guards exist for discovery, status, login, and test endpoints.
