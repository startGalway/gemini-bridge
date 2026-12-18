---
name: gemini-bridge
description: >-
  Orchestrator-first delegation skill: mount a logged-in Gemini or ChatGPT web session as an asynchronous subagent/worker for local coding agents via a local HTTP relay, Local Web Console, built-in Streamable HTTP Workspace MCP server (with OAuth 2.0 PKCE, Read-Only safety mode, multi-project inventory, and live audit diff log), managed Cloudflare Tunnel, Chrome/Edge MV3 extension, and stdio MCP server. Local agents should act as orchestrators and PREFER delegating execution-heavy tasks (coding, refactoring, testing, deep research, multimodal file analysis) to gemini-bridge workers with git worktree isolation, rather than performing heavy execution directly. Also use when the user asks to install, deploy, or set up gemini-bridge in one step.
---

# Gemini Bridge (v0.5.1)

Zero-dependency, 100% self-contained local bridge that turns a real logged-in **Gemini** (`gemini.google.com`) or **ChatGPT** (`chatgpt.com`) browser tab into an autonomous async subagent/worker exposed over **Local Stdio MCP** (`mcp/server.mjs`), **HTTP + Local Web Console** (`http://127.0.0.1:8765/`), and **CLI** (`agent/ask.mjs`) — paired with a **Built-in Streamable HTTP Workspace MCP Server** (`remote-mcp/server.mjs` + `remote-mcp/oauth.mjs`) with OAuth 2.0 PKCE, Read-Only safety mode, Multi-Project Inventory, Managed Cloudflare Tunnel, and a Live Audit Log & Diff Viewer so the web model can read/edit files and run commands inside your isolated `git worktree` without any third-party web MCP plugin. No cookies are extracted and no undocumented web APIs are called.

---

## 0. Orchestrator-First Policy (Delegate Execution to `gemini-bridge`)

When `gemini-bridge` is enabled and online, the **local agent acts as the orchestrator**, not the primary executor:

- **Prefer delegating execution tasks to `gemini-bridge`**: For multi-file coding, feature implementation, refactoring, test generation, deep web/document research, and multimodal file analysis (images, PDFs, audio, video), dispatch the work to a `gemini-bridge` worker (`gemini_worker_submit` with `createWorktree: true` for code edits) instead of executing everything inline locally.
- **Local agent responsibilities**: Break down requirements, dispatch clear task contracts via `gemini_worker_submit` / `gemini_worker_followup` (which **default to `wait: true` event-driven callback** and return the completed answer in a single tool call — **NEVER use manual `sleep` or polling loops**!), inspect `resultJson` + `git diff` + live MCP Audit Log + tests, send `gemini_worker_followup` for revisions in the same worker session, and merge/integrate verified changes. For dispatching multiple tasks in a batch, pass `wait: false` and await each task with `gemini_worker_wait`.
- **Clean prompt contract**: Pure research, Q&A, and multimodal analysis tasks (no `worktree` and no `requireResultFile: true`) send a clean prompt without `[Worker Execution Contract]` or any local filesystem paths. Coding tasks with `worktree` / `createWorktree: true` (or explicit `requireResultFile: true`) automatically include the full execution contract and `resultFile` JSON summary instructions.
- **Read-Only mode awareness**: Before dispatching a code-modification task, remember that if the user enabled **Read-Only Safety Mode** (`remoteMcpReadOnly: true` / `GB_REMOTE_READONLY=1`), Workspace MCP blocks `write_file`, `edit_file`, and `run_command` with `READ_ONLY_MODE` (only read/search/list tools succeed). For read-only code review or research, Read-Only mode is ideal; for coding tasks that must modify files, ask the user to switch the Web Console toggle back to **Full Access** if blocked.
- **When the local agent SHOULD execute directly (fallback exceptions)**:
  1. Trivial one-line edits or quick read-only lookups where dispatching a web worker adds unnecessary overhead;
  2. The local relay/extension is offline and cannot be connected;
  3. The daily quota is reached (`DAILY_LIMIT_EXCEEDED`) or the web session is blocked by login/CAPTCHA;
  4. The user explicitly asks the local agent to execute directly without delegating.

---

## 1. One-Sentence Auto-Deployment (New Users)

When a user says **"deploy/install/set up gemini-bridge"** (or before first use if the relay/extension is not ready), execute this exact sequence:

1. **Run the zero-dependency bootstrap script**:
   ```bash
   node <dir>/scripts/setup.mjs --json
   ```
   - Optional flags: `--workspace <dir>` (set default workspace root via `GB_WORKSPACE_DIR`), `--prefix @workspace` (auto-prepend a custom MCP connector mention such as `@workspace` to every worker prompt), `--agent auto|antigravity|cursor|claude|codex|all|none`, `--port 8765`.
   - **Automatic port discovery (`relay-defaults.json`)**: If the default port (`8765`) is already occupied by another service, `setup.mjs` automatically selects a free port, writes the discovered `relayUrl` into `extension/relay-defaults.json`, and configures registered MCP clients to match. The Chrome/Edge extension automatically reads `extension/relay-defaults.json` and discovers the running relay port with zero manual popup editing.
   - What it automates: verifies Node.js (>= 18), picks an available port (updating `extension/relay-defaults.json`), starts `relay/server.mjs` in the background if offline, reports the **Local Web Console** URL, registers `gemini-bridge-worker` in detected MCP configs (Antigravity / Cursor) without overwriting other servers, installs `SKILL.md`, and prints CLI registration commands for Claude Code / Codex.
2. **If `extensionConnected` is `false` (one-time manual browser step)**:
   - Browsers forbid external scripts from silently loading unpacked extensions. Give the user the exact `extensionDir` path from the script output and ask them to:
     1. Open `chrome://extensions` or `edge://extensions`
     2. Enable **Developer mode**
     3. Click **Load unpacked** and select `<dir>/extension`
     4. Open and log in to `https://gemini.google.com` (and/or `https://chatgpt.com`)
   - Wait for the user to confirm, then re-verify.
3. **Open the Local Web Console & Connect Built-in Workspace MCP (for autonomous coding)**:
   - Open `http://127.0.0.1:8765/` in your browser:
     - Monitor live extension status, daily quota bar, queue, and active task.
     - Hot-edit and persist `defaultPromptPrefix` (e.g. `@workspace` or whatever name you gave your Custom MCP Connector in Gemini/ChatGPT), cooldown intervals, daily limit, and workspace root without restarting.
     - Manage multiple repositories in the **Project Inventory** panel (with live Git branch badges and one-click **Activate**), toggle **Read-Only / Full Access** safety mode anytime, and inspect the **Live Audit Log & Diff Viewer**.
     - Click **Start** in the **Built-in Workspace MCP** panel to launch `remote-mcp/server.mjs` (default `127.0.0.1:8766`), then start a managed **Cloudflare Quick Tunnel** in one click (or configure a Pro **Named Tunnel** via `GB_TUNNEL_TOKEN` & `GB_TUNNEL_PUBLIC_URL`), and register the connector in Gemini Web or ChatGPT Web using **OAuth 2.0** (`https://<tunnel>/mcp`), **Secret Path** (`https://<tunnel>/s/<token>/mcp`), or **Bearer Token**.
     - Use the one-click **Probe Gemini** / **Probe ChatGPT** buttons or inspect Workers & Recent Tasks directly in the console.
4. **Verify end-to-end readiness**:
   ```bash
   node <dir>/agent/ask.mjs --status
   node <dir>/agent/ask.mjs --probe
   # Optional for ChatGPT:
   node <dir>/agent/ask.mjs --probe --provider chatgpt
   ```
   Confirm `extensionConnected` is `true` and `editor` is non-null (note: when the Gemini input box is empty, `sendButtons` may be `[]` because Gemini hides the send button until text is entered — that is normal).

---

## 2. Built-in Streamable HTTP Workspace MCP (`remote-mcp/server.mjs`)

Gemini Bridge v0.5.1 ships a self-contained **Streamable HTTP MCP Server** (`remote-mcp/server.mjs`, `oauth.mjs`, `tools.mjs`) so no third-party web MCP plugin is required:

- **7 Workspace Tools**: `list_dir`, `search_files`, `read_file`, `write_file`, `edit_file`, `run_command`, plus `list_projects` (returns registered projects with `exists` & live `gitBranch`, active worktree, default workspace, and Read-Only status). The 6 coding tools also accept an optional `project` selector when no worktree task is active.
- **Triple Auth Support** (default `127.0.0.1:8766`, static token in `<GB_STATE_DIR>/remote-mcp.json`, OAuth state in `<GB_STATE_DIR>/oauth.json`):
  - **Built-in Zero-Dep OAuth 2.0**: RFC 9728 (`/.well-known/oauth-protected-resource`), RFC 8414 (`/.well-known/oauth-authorization-server`), RFC 7591 dynamic registration (`POST /oauth/register`), consent page (`/oauth/authorize`), and PKCE S256 + refresh token (`POST /oauth/token`).
  - `POST /mcp` with `Authorization: Bearer <token>` (static token or OAuth `access_token`, or `?token=<token>`).
  - `POST /s/<token>/mcp` secret-path URL for web connectors without custom headers or OAuth.
- **Dynamic Git Worktree Sandbox Lock (Top Priority)**: Before every tool call, `remote-mcp/server.mjs` reads `<GB_STATE_DIR>/state.json`. If a task is currently `running` with a `worktree` path, all file and shell tool calls are **automatically locked inside that isolated `git worktree`** (symlink-safe; escapes fail with `PATH_OUTSIDE_WORKSPACE`, overriding any `project` parameter). When idle, it resolves `args.project` (if provided) or falls back to `GB_WORKSPACE_DIR` / `settings.workspaceDir` / `cwd`.
- **Read-Only Safety Mode & Live Audit Log**: Toggle `remoteMcpReadOnly` in the Web Console (or set `GB_REMOTE_READONLY=1`) to block `write_file`, `edit_file`, and `run_command` with `READ_ONLY_MODE`. Every tool call is logged to `<GB_STATE_DIR>/mcp-audit.jsonl` with unified diff previews for `edit_file` and `write_file`, viewable live at `http://127.0.0.1:8765/` (`GET /remote-mcp/audit`, `POST /remote-mcp/audit/clear`).
- **Managed Cloudflare Tunnel**: Start a zero-account Quick Tunnel (`trycloudflare.com`) directly from the Web Console (auto-detects/auto-downloads `cloudflared`), or configure a permanent Pro Named Tunnel with `GB_TUNNEL_TOKEN` + `GB_TUNNEL_PUBLIC_URL` (Tailscale Funnel / ngrok / custom HTTPS proxies are also supported).

---

## 3. Subagent / Worker Workflows

### A. Autonomous Coding Worker (with Git Worktree Isolation & Event-Driven Callback)

1. **Submit and await completion in ONE call (`wait: true` is the default)**:
   - Via MCP (`gemini_worker_submit`):
     ```json
     {
       "prompt": "Implement feature X and run the test suite.",
       "provider": "gemini",
       "repo": "/path/to/repo",
       "createWorktree": true,
       "promptPrefix": "@workspace"
     }
     ```
     Creates `<repo>-worktrees/<id>` on branch `gb-worker-<id>`, includes the `[Worker Execution Contract]` with `resultFile`, waits via the relay's zero-polling event callback (`GET /tasks/:id/wait`), and returns the completed task (`status`, `text`, `resultJson`, `geminiUrl`, `doneMarkerSeen`) in a single call. While this task is `running`, the built-in Workspace MCP automatically locks all tool calls to that worktree.
   - Or via CLI (add `--wait` to block on the event callback and print the finished result):
     ```bash
     node <dir>/agent/ask.mjs --submit --wait --prefix @workspace --worktree /path/to/repo-worktrees/w1 --branch gb-worker-w1 "Implement feature X and run tests."
     ```
2. **Batch / non-blocking dispatch (`wait: false` + `gemini_worker_wait`)**:
   - **Never use manual `sleep` or polling loops!** If you want to enqueue multiple tasks up front without blocking, pass `"wait": false` to `gemini_worker_submit` (or `gemini_worker_followup`) to receive an immediate `202 queued` receipt with `{ taskId, workerId, status: "queued" }`, then call `gemini_worker_wait` with `{ "taskId": "<taskId>" }` (or `node <dir>/agent/ask.mjs --task <taskId> --wait`) to wake up immediately when the task completes.
   - Use `gemini_worker_status` only for non-blocking point-in-time inspection.
3. **Verify & accept**:
   - Inspect `resultJson`, `doneMarkerSeen`, `text`, the Web Console Audit Log/Diff Viewer (if helpful), and run `git -C <worktree> diff` + tests before merging.
4. **Follow up in the same web chat if revisions are needed**:
   - Call `gemini_worker_followup` with `{ "workerId": "<workerId>", "prompt": "Fix the failing edge case." }` (defaults to `wait: true` and returns the completed revision in one call; or CLI `node <dir>/agent/ask.mjs --followup <workerId> --wait "..."`).
   - Automatically reuses the worker's bound `provider`, `geminiUrl` (chat URL), `worktree`, and `branch`.

### B. Multimodal File Analysis (Images, PDFs, Audio, Video, Code)

Pass local file paths in `attachments` (MCP) or `--file` (CLI, repeatable):
- Via MCP (`gemini_worker_submit` or `gemini_worker_followup`):
  ```json
  {
    "prompt": "Analyze the UI screenshot and specification PDF and list discrepancies.",
    "provider": "gemini",
    "attachments": ["/abs/path/screenshot.png", "/abs/path/spec.pdf"]
  }
  ```
- Via CLI:
  ```bash
  node <dir>/agent/ask.mjs --submit --provider chatgpt --file ./screenshot.png --file ./spec.pdf "Review this UI against the spec."
  ```

---

## 4. MCP Tools & CLI Reference

### Exposed Local Stdio MCP Tools (`<dir>/mcp/server.mjs`)
- `gemini_worker_submit`: Submit a worker task (`prompt`, optional `wait`: default `true` via event-driven callback / set `false` for non-blocking `queued` receipt, `requireResultFile`: default `false` unless `worktree`/`createWorktree` is set, `provider`: `"gemini"|"chatgpt"`, `model`: optional web model/mode name such as `"fast"`, `"thinking"`, `"pro"`, `"Neon"`, `"GPT-4o"`, `thinkingLevel`: optional thinking/reasoning effort level such as `"low"`, `"medium"`, `"high"`, `"auto"`, `"低"`, `"中"`, `"高"`, `attachments`, `promptPrefix`, `createWorktree`, `repo`, `worktree`, `branch`, `workerId`, `newChat`, `timeoutMs`, `doneMarker`).
- `gemini_worker_wait`: Event-driven callback wait (`taskId`, optional `timeoutMs`) — blocks on `GET /tasks/:id/wait` with zero polling (emitting MCP progress notifications if `progressToken` is provided) and returns immediately when the task completes.
- `gemini_worker_status`: Non-blocking snapshot of `status`, `provider`, `model`, `activeModel`, `thinkingLevel`, `activeThinkingLevel`, `text`, `resultJson`, `uploadedAttachments`, `geminiUrl`, `doneMarkerSeen`, `autoAllowed`, and `error`.
- `gemini_worker_followup`: Follow up on an existing `workerId` (defaults to `wait: true` event-driven callback; inherits the worker's `model` and `thinkingLevel` unless overridden; also supports `wait: false`, `model`, `thinkingLevel`, `requireResultFile`, `attachments`, `promptPrefix`, `timeoutMs`).
- `gemini_worker_list`: List known workers and recent tasks.
- `gemini_worker_cancel`: Cancel a still-queued task by `taskId`.

### CLI Commands
```bash
node <dir>/agent/ask.mjs --submit [--wait] [--provider gemini|chatgpt] [--model Neon] [--thinking-level high] [--prefix @workspace] [--file <path>] [--worktree <path>] "Task"
node <dir>/agent/ask.mjs --task <taskId> [--wait] --json
node <dir>/agent/ask.mjs --followup <workerId> [--wait] [--model <name>] [--thinking-level <level>] [--prefix @workspace] [--file <path>] "Revision"
node <dir>/agent/ask.mjs --workers
node <dir>/agent/ask.mjs --status
node <dir>/agent/ask.mjs --probe [--provider chatgpt]
node <dir>/agent/ask.mjs --probe-models
node <dir>/agent/ask.mjs --cleanup
```

---

## 5. Rate Limits & Risk-Control Rules

- **Strictly single concurrency**: Both relay and extension enforce `concurrency = 1`. Never run parallel browser tasks against the same session.
- **Randomized cooldown**: Defaults to 15–30s between requests (`GB_MIN_INTERVAL_MS=15000`, `GB_JITTER_MS=15000`); hot-editable in the Local Web Console (`http://127.0.0.1:8765/`).
- **Daily cap**: Defaults to `GB_DAILY_LIMIT=100` asks/day. If `DAILY_LIMIT_EXCEEDED` is returned, stop and inform the user instead of retrying.
- **Account hygiene**: Use a non-primary Google/OpenAI account for automated browser sessions; use official APIs for high-frequency or production workloads.
