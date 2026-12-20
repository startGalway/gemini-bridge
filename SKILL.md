---
name: gemini-bridge
description: >-
  Orchestrator-first delegation skill: mount logged-in Gemini, ChatGPT, Claude, DeepSeek, Kimi, or Grok web sessions as asynchronous subagents/workers and a local OpenAI/Anthropic /v1 gateway for local coding agents via a zero-trust local HTTP relay, Local Web Console, relay-native Git Worktree manager, built-in Streamable HTTP Workspace MCP server (with OAuth 2.0 PKCE + Tunnel Owner Token verification, Read-Only safety mode, multi-project inventory, and live audit diff log), managed Cloudflare Tunnel, Chrome/Edge MV3 extension, and stdio MCP server. Local agents should act as orchestrators and PREFER delegating execution-heavy tasks (coding, refactoring, testing, deep research, multimodal file analysis) to gemini-bridge workers with git worktree isolation, rather than performing heavy execution directly. Also use when the user asks to install, deploy, or set up gemini-bridge in one step.
---

# Gemini Bridge (v0.5.2)

Zero-dependency, 100% self-contained local bridge that turns real logged-in **Gemini** (`gemini.google.com`), **ChatGPT** (`chatgpt.com`), **Claude** (`claude.ai`), **DeepSeek** (`chat.deepseek.com`), **Kimi** (`kimi.com` / `kimi.moonshot.cn`), and **Grok** (`grok.com`) browser tabs into autonomous async subagents/workers exposed over **Local Stdio MCP** (`mcp/server.mjs`, 6 tools with lazy relay autostart & live progress notifications), **OpenAI & Anthropic Local `/v1` Gateway** (`relay/gateway.mjs`), **HTTP + Bilingual (`EN` / `中文`) Local Web Console** (`http://127.0.0.1:<port>/`, default `8765`, auto-discovered from `extension/relay-defaults.json`), and **Unified CLI** (`npx gemini-bridge` / `scripts/cli.mjs` & `agent/ask.mjs`) — powered by a **Dedicated Managed Worker Browser** (`relay/browser.mjs`, `~/.gemini-bridge/browser-profile` with 24/7 keepalive watchdog and zero CDP flags), a **Multi-Tab Concurrent Worker Pool** (`maxConcurrency` default `3`, two-stage staggered launch lock, human-tab non-hijacking, `/u/<N>/` Google multi-account inheritance, and LRU background tab recycling), a **Relay-Native Git Worktree Manager** (`relay/worktree.mjs`), and a **Pluggable / Hybrid Web-to-Local Workspace MCP Architecture** supporting BOTH **1-click reuse of third-party external MCP connectors** (such as `@webcodex`, `@filesystem`, `@desktop-commander`) AND `gemini-bridge`'s **Built-in Streamable HTTP Workspace MCP Server** (`remote-mcp/server.mjs` + `remote-mcp/oauth.mjs`) with OAuth 2.0 PKCE, Public Tunnel Owner Token verification, Read-Only safety mode, Multi-Project Inventory, Managed Cloudflare Tunnel, and a Live Audit Log & Diff Viewer. No cookies are extracted and no undocumented web APIs are called.

---

## 0. Orchestrator-First Policy (Delegate Execution to `gemini-bridge`)

When `gemini-bridge` is enabled and online, the **local agent acts as the orchestrator**, not the primary executor:

- **Prefer delegating execution tasks to `gemini-bridge`**: For multi-file coding, feature implementation, refactoring, test generation, Deep Research (`mode: "deep_research"`), Canvas artifact generation (`mode: "canvas"`), and multimodal file analysis (images, PDFs, audio, video), dispatch the work to a `gemini-bridge` worker (`gemini_worker_submit` with `createWorktree: true` for code edits, plus optional `fallbackProviders` across `gemini`, `chatgpt`, `claude`, `deepseek`, `kimi`, `grok`) instead of executing everything inline locally.
- **Event-driven single-call waiting (NEVER sleep or poll!)**: `gemini_worker_submit` and `gemini_worker_followup` **default to `wait: true`**, blocking on the relay's zero-polling event callback (`GET /tasks/:id/wait`) while streaming live MCP `notifications/progress` (`phase`, `thoughtSummary`, `textLen`, `partialText`), and return the finished answer (`text`, `resultJson`, `citations`, `artifacts`, `images`) in a single tool call. For dispatching multiple tasks in a batch, pass `wait: false` and await each task with `gemini_worker_wait`.
- **Clean prompt contract & high-fidelity Markdown**: Pure research, Q&A, and multimodal tasks (no `worktree` and no `requireResultFile: true`) send a clean prompt without `[Worker Execution Contract]` or local filesystem paths, and return high-fidelity Markdown preserving ```` ```lang ```` code fences, exact leading indentation, tables, and `[title](url)` citations. Coding tasks with `worktree` / `createWorktree: true` (or `requireResultFile: true`) automatically include the execution contract and `resultFile` JSON summary instructions.
- **Workspace MCP vs. Local `/v1` Gateway positioning**:
  - Use **Stdio Worker MCP + Built-in Workspace MCP (`createWorktree: true`)** for autonomous multi-step coding, file editing, and running tests inside an isolated `git worktree`.
  - Use the **Local `/v1` Gateway** (`/v1/models`, `/v1/chat/completions`, `/v1/messages`) when the user wants to select web models directly in an IDE `/model` dropdown (Cursor, Cline, Continue, Claude Code) for interactive chat, reasoning (`thinking` blocks), or code review.
- **Read-Only mode awareness (global & per-task `readOnly: true`)**:
  - **Hard read-only (`builtin` Workspace MCP)**: Global **Read-Only Safety Mode** (`remoteMcpReadOnly: true` / `GB_REMOTE_READONLY=1`) or per-task `readOnly: true` blocks `write_file`, `edit_file`, and `run_command` with `READ_ONLY_MODE` (ask the user to toggle **Full Access** in the Web Console before dispatching code-modification tasks when global mode is on).
  - **External connectors (e.g. `@webcodex`)**: Per-task `readOnly: true` enforces strict read-only `[Worker Execution Contract]` wording and makes extension `autoAllow` refuse mutating/ambiguous tool permission prompts, while final enforcement still depends on the external MCP server's own permissions.
  - Passing `readOnly: true` with `createWorktree: true` is rejected with `READ_ONLY_CONFLICT`, and `readOnly` inherits across `gemini_worker_followup` calls unless overridden.
- **When the local agent SHOULD execute directly (fallback exceptions)**:
  1. Quick read-only checks (e.g., listing/inspecting a local directory, verifying whether a target path exists, or locating candidate paths when a local lookup takes seconds) and trivial one-line edits where dispatching a web worker adds unnecessary overhead — do not force heavy delegation ceremony or stall with long pre-flight lectures when fast local read-only inspection is clearly better or needed first to locate candidate paths;
  2. All configured providers/sessions are offline and cannot be connected;
  3. The daily quota is reached (`DAILY_LIMIT_EXCEEDED`) or sessions are blocked by login/CAPTCHA (`AUTH_REQUIRED` / `CAPTCHA_REQUIRED`);
  4. The user explicitly asks the local agent to execute directly without delegating.

---

## 1. One-Sentence Auto-Deployment (New Users)

When a user says **"deploy/install/set up gemini-bridge"** (or before first use if not yet configured), execute this sequence:

1. **Run the zero-dependency bootstrap CLI / script**:
   ```bash
   node <dir>/scripts/setup.mjs --json
   # Or via npx / unified CLI:
   npx gemini-bridge setup --json
   ```
   - Optional flags: `--workspace <dir>`, `--connector <@webcodex|builtin|none>`, `--prefix-scope <coding|always>`, `--prefix @workspace`, `--max-concurrency <1..8>`, `--launch-browser`, `--keepalive-browser`, `--agent auto|antigravity|cursor|claude|codex|all|none`, `--port 8765`, `--daemon` (install OS login service via `systemd --user` / `launchd` / Windows startup), `--generate-token`. `setup.mjs` also safely reports `detectedExternalMcps` (server names only, zero secrets).
   - **Automatic port discovery (`extension/relay-defaults.json`)**: If port `8765` is busy, `setup.mjs` picks a free port, updates `extension/relay-defaults.json`, starts `relay/server.mjs`, merges `gemini-bridge-worker` into MCP configs, and installs `SKILL.md`. The MV3 extension, `agent/ask.mjs`, and `mcp/server.mjs` all auto-discover this port from `extension/relay-defaults.json` (when `GB_RELAY`/`GB_PORT`, and `--relay` for `ask.mjs`, are unset). Always check `extension/relay-defaults.json` or `node <dir>/agent/ask.mjs --status` before hitting relay HTTP endpoints directly.
   - **First-time connector check (`detectedExternalMcps`)**: Inspect `detectedExternalMcps` in `setup.mjs --json` (or `GET /connectors/detect`). If an external Web-to-Local MCP such as `@webcodex` is already mounted, recommend switching to `workspaceMcpMode: "external"` + `externalConnector: "@webcodex"` + `prefixScope: "coding"` (or passing `--connector @webcodex --prefix-scope coding`) rather than setting up Built-in Workspace MCP on port `8766` + Cloudflare Tunnel.
   - **Optional host slash-commands & lightweight subagents**: Run `node <dir>/scripts/cli.mjs plugin install` (`npx gemini-bridge plugin install`) to install `/gb`, `/gb-gemini`, `/gb-chatgpt`, `/gb-research` skills/commands for Antigravity and Claude Code (including Claude Code's `haiku` forwarder `~/.claude/agents/gb-worker.md`).
2. **If `extensionConnected` is `false` (start Dedicated Managed Worker Browser or connect existing browser)**:
   - Launch or manage the **Dedicated Managed Worker Browser** (`~/.gemini-bridge/browser-profile`, auto-preferring `Edge -> Chromium -> Brave -> Chrome`, with anti-background-throttling flags and **strictly NO `--remote-debugging-port`, `--enable-automation`, or `--headless`** so daily browsing stays isolated and Google/Cloudflare login passes cleanly):
     ```bash
     node <dir>/scripts/cli.mjs browser start --browser auto --minimized
     # Or open a visible first-time login window (also available via "Open Login Window" in the Web Console):
     node <dir>/scripts/cli.mjs launch-browser --provider gemini
     ```
   - **Linux GUI troubleshooting**: Headless/SSH shells without `DISPLAY`/`XAUTHORITY` cannot launch the visible Edge/browser window directly. Run the relay via `systemd --user` (`daemon install`) or pass `DISPLAY=:0` (with matching `XAUTHORITY` if needed); `scripts/daemon.mjs` generates an unquoted `WorkingDirectory=` and `PassEnvironment=` for GUI env inheritance.
   - Or guide the user to load unpacked manually in their main Chrome/Edge (`chrome://extensions` → **Developer mode** → **Load unpacked** → `<dir>/extension`, or build a zip via `node <dir>/scripts/cli.mjs pack-extension`) and sign in to `gemini.google.com`, `chatgpt.com`, `claude.ai`, `chat.deepseek.com`, `kimi.com`, or `grok.com`. Multiple browser profiles can connect simultaneously (`extensionSessions` pool), and each `tabPool: true` session runs up to `maxConcurrency` (default `3`) background worker tabs in parallel without ever hijacking human foreground tabs (preserving Google `/u/<N>/` multi-account paths automatically).
3. **Open the Local Web Console & Connect Built-in Workspace MCP (for autonomous coding)**:
   - Open the Bilingual (`EN` / `中文`) Web Console (`http://127.0.0.1:<port>/` — check `extension/relay-defaults.json` or `ask.mjs --status` for the active port; default `8765`):
     - Control the **Dedicated Worker Browser & Multi-Tab Pool (`#workerBrowserPanel`)** (live `RUNNING (PID ...)` state, 24/7 keepalive watchdog, auto-launch on task, concurrency slot meter `inFlightCount / maxConcurrency`, **Open Login Window**, and **Recycle Idle Tabs**), monitor connected browser sessions (`extensionSessions` with `tabPool` & active/managed tab badges), quota bar, live streaming `task.progress` (`phase`, `thoughtSummary`, `partialText`), **Git Worktrees** (live colorized diff, 1-click merge & delete), and **Local `/v1` IDE Gateway** endpoints.
     - Start **Built-in Workspace MCP** (`127.0.0.1:8766`) and click **Start Tunnel** for a zero-account Cloudflare Quick Tunnel (or Named Tunnel via `GB_TUNNEL_TOKEN` + `GB_TUNNEL_PUBLIC_URL`), then register `https://<tunnel>/mcp` (OAuth 2.0 PKCE — enter the console's **Workspace Owner Token** when approving `/oauth/authorize` over a public tunnel!), `https://<tunnel>/s/<token>/mcp`, or Bearer Token in your web provider.
4. **Verify end-to-end readiness**:
   ```bash
   node <dir>/agent/ask.mjs --status
   node <dir>/agent/ask.mjs --probe --provider gemini
   node <dir>/agent/ask.mjs --probe-models
   ```
   Confirm `extensionConnected: true`, `editor` is non-null, and `health.status === "ok"`.

---

## 2. Dual-Mode Pluggable Workspace MCP Architecture & Security Hardening

`gemini-bridge` lets users choose between **reusing any external Web-to-Local MCP connector** they already have connected in their web AI chat OR using **Gemini Bridge's Built-in Workspace MCP** (`workspaceMcpMode`: `"external" | "builtin" | "none"`, `prefixScope`: `"coding" | "always"`):

- **Option A — Reuse External Web-to-Local MCP (e.g. `@webcodex`, `@filesystem`, `@desktop-commander`)**:
  - **Zero extra tunnel needed**: If the user already mounted `@webcodex` (or another Web-to-Local MCP) in Gemini/ChatGPT/Claude, set `connector: "@webcodex"` per task (`gemini_worker_submit`) or configure globally via `POST /config` (`{ "workspaceMcpMode": "external", "externalConnector": "@webcodex", "prefixScope": "coding" }`) or `setup.mjs --connector @webcodex --prefix-scope coding`.
  - **Auto-Discovery (`GET /connectors/detect`)**: Safely scans `~/.gemini/config/mcp_config.json`, `~/.cursor/mcp.json`, and `~/.claude.json` for server names and loopback endpoints + live reachability (never reading or exposing tokens, `Authorization` headers, or `env` values).
  - **Smart `prefixScope: "coding"` & Sandbox-Safe Inline JSON Contract**: Pure Q&A and research tasks stay 100% clean (no `@webcodex` prefix). Coding tasks (`worktree`, `createWorktree: true`, `projectDir`, `codingTask: true`, or `requireResultFile: true`) automatically prepend `@webcodex` and use an external-sandbox-safe `[Worker Execution Contract]` targeting `worktree || projectDir` that asks for an inline fenced ```` ```json ```` summary before `<<TASK_DONE>>` (parsed automatically into `task.resultJson` without writing outside the project sandbox!). Both `connector` and `projectDir` persist on the worker so `gemini_worker_followup` reuses them automatically.
  - **Soft Read-Only with `readOnly: true`**: When `readOnly: true` is set, the relay emits a strict read-only `[Worker Execution Contract]` and the extension `autoAllow` refuses mutating or ambiguous tool permission prompts; however, final write/exec enforcement still depends on the external MCP server's own permissions.
- **Option B — Built-in Streamable HTTP Workspace MCP (`remote-mcp/server.mjs` on port `8766`)**:
  - **7 Workspace Tools (`remote-mcp/tools.mjs`)**: `list_dir`, `search_files`, `read_file`, `write_file`, `edit_file`, `run_command`, and `list_projects`.
  - **Dynamic Git Worktree Sandbox Lock & Hard Read-Only**: When a task is `running` with a `worktree`, all file and shell tools are strictly locked inside that worktree (`PATH_OUTSIDE_WORKSPACE` on any escape attempt). When per-task `readOnly: true` (or global `remoteMcpReadOnly: true`) is active, `write_file`, `edit_file`, and `run_command` are hard-blocked with `READ_ONLY_MODE`. Passing `readOnly: true` with `createWorktree: true` is rejected with `READ_ONLY_CONFLICT`.
- **Zero-Trust Security (`v0.5.1`)**:
  - **Loopback Relay CSRF & WS Guard**: `relay/server.mjs` enforces strict `Origin`, `Sec-Fetch-Site`, and `Content-Type: application/json` checks (`403 FORBIDDEN_ORIGIN` / `415 INVALID_CONTENT_TYPE`) plus `/ws` upgrade `Origin` validation so malicious websites cannot hijack `127.0.0.1`.
  - **Public Tunnel OAuth Owner Proof & `/health` Scrubbing**: Approving `/oauth/authorize` over any proxied/tunnel request requires constant-time verification of the **Workspace Owner Token** (`403 OWNER_TOKEN_REQUIRED`), and unauthenticated proxied `GET /health` omits `activeWorkspace` / `activeWorktree` host paths.

---

## 3. Subagent / Worker Workflows

### A1. Autonomous Coding Worker — Option A: Reuse External MCP (`@webcodex` + `projectDir` or `createWorktree`)

```json
{
  "prompt": "Implement feature X and run the test suite.",
  "provider": "gemini",
  "connector": "@webcodex",
  "projectDir": "/path/to/project"
}
```
- Or combine `"connector": "@webcodex"` with `"repo": "/path/to/repo", "createWorktree": true` for git worktree isolation!
- For read-only review/inspection, pass `"readOnly": true` (omit `createWorktree: true`, which returns `READ_ONLY_CONFLICT`). The contract switches to strict read-only wording and extension `autoAllow` refuses mutating/ambiguous prompts (final enforcement still depends on the external MCP server's own permissions).
- `extension/content.js` automatically approves `@webcodex` / external MCP tool permission prompts (`work_on_project`, `edit_project_files`, `run_shell`, etc.) when `autoAllow` is active and `readOnly` is `false`.
- Follow up via `gemini_worker_followup` (`{ "workerId": "<workerId>", "prompt": "Add edge-case tests." }`) — automatically reuses the worker's bound `@webcodex` connector, `projectDir` / `worktree`, `readOnly` flag, and web chat session!

### A2. Autonomous Coding Worker — Option B: Built-in Workspace MCP (Relay-Managed Git Worktree + Failover)

1. **Submit and await completion in ONE call (`wait: true` default)**:
   ```json
   {
     "prompt": "Implement feature X and run the test suite.",
     "provider": "gemini",
     "fallbackProviders": ["chatgpt", "claude"],
     "model": "Neon",
     "thinkingLevel": "high",
     "repo": "/path/to/repo",
     "createWorktree": true,
     "connector": "builtin",
     "promptPrefix": "@workspace"
   }
   ```
   - Relay creates and tracks the isolated worktree (`GET /worktrees`), locks Workspace MCP tools to it while running, streams MCP `notifications/progress`, and returns `{ status, text, resultJson, citations, artifacts, failoverHistory, geminiUrl, doneMarkerSeen }`.
   - For read-only analysis/review with the built-in server, pass `"readOnly": true` (without `createWorktree: true`, which is rejected with `READ_ONLY_CONFLICT`); `write_file`, `edit_file`, and `run_command` are hard-blocked with `READ_ONLY_MODE` for that task.
   - For parallel/batch queueing, pass `"wait": false` and await each `taskId` via `gemini_worker_wait` (never poll!).
2. **Review Diff, Follow Up, or Merge**:
   - Inspect `GET /worktrees/:id/diff` (or `git -C <worktree> diff` + Web Console **Git Worktrees** / **Audit Log**).
   - Send revisions in the exact same chat tab via `gemini_worker_followup` (`{ "workerId": "<workerId>", "prompt": "Fix edge case Y." }`, default `wait: true`).
   - Merge and clean up via `POST /worktrees/:id/merge` and `DELETE /worktrees/:id` (or git CLI).

### B. Deep Research, Canvas & Multimodal File Analysis

- **Deep Research (`mode: "deep_research"`)**: Extension toggles Deep Research mode in the web UI, automatically confirms `"Start research"` / `"开始研究"` plan cards when `autoAllow` is enabled, streams `thoughtSummary` + `partialText`, and returns high-fidelity Markdown with structured `citations`.
- **Multimodal Attachments**: Pass local file paths in `attachments` (MCP) or repeatable `--file` (CLI) across images, PDFs, audio, video, and code files.

---

## 4. MCP Tools, `/v1` Gateway & CLI Reference

### Local Stdio MCP Tools (`<dir>/mcp/server.mjs` — 6 Tools, Lazy Relay Autostart)
- `gemini_worker_submit`: `prompt`, `wait` (default `true`), `provider` (`"gemini"|"chatgpt"|"claude"|"deepseek"|"kimi"|"grok"`), `fallbackProviders`, `model`, `thinkingLevel` (`"low"|"medium"|"high"|"auto"`), `mode` (`"default"|"deep_research"|"canvas"|"web_search"`), `connector` (`"@webcodex"|"builtin"|"none"`), `projectDir`, `codingTask`, `readOnly` (boolean; hard-enforced with `READ_ONLY_MODE` on `builtin`, strict contract + fail-closed `autoAllow` on external connectors; rejects `readOnly: true` + `createWorktree: true` with `READ_ONLY_CONFLICT`), `requireResultFile`, `attachments`, `promptPrefix`, `createWorktree`, `repo`, `worktree`, `branch`, `workerId`, `newChat`, `timeoutMs`, `doneMarker`.
- `gemini_worker_wait`: Event-driven wait (`taskId`, `timeoutMs`) with live MCP `notifications/progress`.
- `gemini_worker_status`: Non-blocking snapshot (`status`, `progress`, `provider`, `connector`, `connectorMode`, `projectDir`, `readOnly`, `activeModel`, `activeThinkingLevel`, `mode`, `failoverHistory`, `text`, `resultJson`, `citations`, `artifacts`, `images`, `interactiveCard`, `uploadedAttachments`, `geminiUrl`, `doneMarkerSeen`, `autoAllowed`, `error`).
- `gemini_worker_followup`: Follow up on `workerId` (default `wait: true`; automatically inherits worker `connector`, `projectDir`, & `readOnly` unless overridden; supports `connector`, `projectDir`, `codingTask`, `readOnly`, `model`, `thinkingLevel`, `mode`, `requireResultFile`, `attachments`, `promptPrefix`, `timeoutMs`).
- `gemini_worker_list`: List workers and recent tasks.
- `gemini_worker_cancel`: Cancel a queued `taskId`.

### Relay Worker Browser, Connector, Worktree & Local `/v1` Gateway Endpoints (`http://127.0.0.1:<port>`)
> Check `extension/relay-defaults.json` (or `node <dir>/agent/ask.mjs --status`) for the active relay port before hitting HTTP endpoints directly (default `8765`). `agent/ask.mjs` and `mcp/server.mjs` auto-discover it when `GB_RELAY`/`GB_PORT` (and `--relay`) are unset.
- Dedicated Worker Browser & Tab Pool: `GET /worker-browser/status`, `POST /worker-browser/start`, `POST /worker-browser/stop`, `POST /extension/close-idle-tabs`
- Connectors & Config: `GET /connectors/detect`, `GET /config`, `POST /config` (`maxConcurrency`, `maxPoolTabs`, `workerBrowserPreferred`, `workerBrowserMinimized`, `workerBrowserKeepAlive`, `workerBrowserAutoLaunch`, `workspaceMcpMode`, `externalConnector`, `externalConnectorUrl`, `prefixScope`)
- Worktrees: `GET /worktrees`, `GET /worktrees/:id/diff`, `POST /worktrees/:id/merge`, `DELETE /worktrees/:id`
- Task Stream: `GET /tasks/:id/wait`, `GET /tasks/:id/stream` (SSE `event: progress` & `event: done`)
- Local `/v1` IDE Gateway: `GET /v1/models`, `POST /v1/chat/completions` (JSON + SSE), `POST /v1/messages` (JSON + SSE with `thinking` blocks), `POST /v1/messages/count_tokens`

### Unified CLI Commands
```bash
npx gemini-bridge setup [--workspace <dir>] [--connector <@webcodex|builtin|none>] [--prefix-scope <coding|always>] [--prefix @workspace] [--max-concurrency <1..8>] [--launch-browser] [--keepalive-browser] [--daemon] [--json]
npx gemini-bridge browser <start|stop|status> [--browser auto|edge|chrome|chromium|brave] [--minimized] [--keepalive] [--json]
npx gemini-bridge plugin <install|uninstall|status> [--target-home <dir>] [--json]
npx gemini-bridge daemon <install|uninstall|status>
npx gemini-bridge launch-browser [--browser auto|edge|chrome|chromium|brave] [--minimized] [--provider gemini|chatgpt|claude|deepseek|kimi|grok] [--profile-dir <dir>] [--dry-run] [--json]
npx gemini-bridge pack-extension [--out <zipPath>]

node <dir>/agent/ask.mjs --submit [--wait] [--stream] [--connector @webcodex|builtin|none] [--project-dir <dir>] [--coding] [--provider gemini|chatgpt|claude|deepseek|kimi|grok] [--fallback chatgpt,claude] [--mode default|deep_research|canvas|web_search] [--model Neon] [--thinking-level high] [--prefix @workspace] [--file <path>] [--worktree <path>] "Task"
node <dir>/agent/ask.mjs --task <taskId> [--wait] [--stream] --json
node <dir>/agent/ask.mjs --followup <workerId> [--wait] [--stream] [--connector <val>] [--coding] [--mode <mode>] [--model <name>] [--thinking-level <level>] "Revision"
node <dir>/agent/ask.mjs --worktrees
node <dir>/agent/ask.mjs --workers
node <dir>/agent/ask.mjs --status
node <dir>/agent/ask.mjs --probe [--provider claude]
node <dir>/agent/ask.mjs --probe-models
```

---

## 5. Concurrency, Rate Limits & Risk-Control Rules

- **Multi-Tab Concurrent Pool (`maxConcurrency = 3` default, `1..8`)**: `tabPool: true` sessions execute up to `maxConcurrency` distinct workers in parallel across extension-managed background tabs (`maxPoolTabs = 6` default, `1..12` with LRU idle eviction), using a **two-stage staggered launch lock** (releasing the per-provider launch gate immediately on `gb-ask-submitted` while generations stream in parallel). Follow-up tasks sharing the same `workerId` serialize on their bound tab, human foreground/busy tabs are never hijacked, Google `/u/<N>/` multi-account URLs are inherited automatically, and legacy non-`tabPool` sessions fall back to `1x` serial concurrency.
- **Randomized cooldown & launch stagger**: Defaults to `GB_MIN_INTERVAL_MS=15000`, `GB_JITTER_MS=15000` (staggering consecutive tab launches on the same provider while avoiding blocking parallel tasks for minutes); hot-editable in the Local Web Console.
- **Daily cap**: Defaults to `GB_DAILY_LIMIT=100` asks/day. If `DAILY_LIMIT_EXCEEDED` is returned, stop and inform the user instead of retrying.
- **Account hygiene**: Use the Dedicated Managed Worker Browser (`~/.gemini-bridge/browser-profile`, zero CDP flags) with secondary accounts for automated sessions; use official APIs for high-volume production workloads.
