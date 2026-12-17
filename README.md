# Gemini Bridge — Mount Gemini & ChatGPT Web as Async Subagents for Local Coding Agents

<p align="left">
  <img src="https://img.shields.io/badge/version-v0.4.0-2ea44f?style=for-the-badge" alt="Version" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/Dependencies-Zero-00bcd4?style=for-the-badge" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/MCP-Stdio%20%2B%20Streamable%20HTTP-7c3aed?style=for-the-badge" alt="MCP Server" />
  <img src="https://img.shields.io/badge/Web%20UI-Local%20Dashboard-0ea5e9?style=for-the-badge" alt="Local Web UI" />
  <img src="https://img.shields.io/badge/Providers-Gemini%20%7C%20ChatGPT-4285F4?style=for-the-badge&logo=google&logoColor=white" alt="Providers" />
  <img src="https://img.shields.io/badge/Multimodal-Image%20%C2%B7%20PDF%20%C2%B7%20Audio%20%C2%B7%20Video-ff6f00?style=for-the-badge" alt="Multimodal" />
  <img src="https://img.shields.io/badge/Extension-Manifest%20V3-fbbc04?style=for-the-badge&logo=googlechrome&logoColor=black" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge" alt="License MIT" />
</p>

**English** | [简体中文](README.zh-CN.md)

**Gemini Bridge** is a zero-dependency, **100% self-contained** local bridge and orchestration layer that turns your real logged-in **Gemini** (`gemini.google.com`) and **ChatGPT** (`chatgpt.com`) browser sessions into autonomous async subagents for local coding agents (Codex CLI, Claude Code, Antigravity, Cursor, Windsurf, etc.)—with **multimodal local file upload** (images, PDFs, audio, video, code), **isolated Git worktrees**, a **Built-in Streamable HTTP Workspace MCP Server**, and a **Built-in Local Web Management UI**.

### What's New in v0.4.0

1. **Built-in Streamable HTTP Workspace MCP (`remote-mcp/server.mjs`) — 100% Self-Contained Closed Loop**:
   - **No third-party web MCP plugin needed.** Exposes 6 sandboxed workspace coding tools (`list_dir`, `search_files`, `read_file`, `write_file`, `edit_file`, `run_command`) over Streamable HTTP (`POST /mcp` with Bearer token or secret path `POST /s/<token>/mcp`).
   - Connect directly to **Gemini Web** or **ChatGPT Web** Custom MCP Connectors via free `cloudflared tunnel --url http://127.0.0.1:8766` (or Tailscale Funnel / ngrok / your own HTTPS domain).
   - **Dynamic Worktree Sandbox Lock**: Reads `<GB_STATE_DIR>/state.json` before every tool call and automatically locks all file and shell operations inside the currently running task's isolated `git worktree` (symlink-safe boundary check).
2. **Built-in Local Web Management UI (`http://127.0.0.1:8765/`)**:
   - Zero-dependency dark-mode dashboard served directly by the local relay:
     - Live extension connection status, daily quota bar, queue, and active task;
     - Hot-edit & persist custom `defaultPromptPrefix` (e.g. `@workspace` or whatever name you gave your Custom Connector), cooldown intervals, daily limit, and workspace root without restarting;
     - One-click **Start / Stop** for the Built-in Workspace MCP server + copyable endpoint / secret-path URL and `cloudflared` tunnel command;
     - Workers & Recent Tasks viewer, quick async task submission, and one-click Gemini / ChatGPT Probe.

Paired with the extension's **always-on permission auto-approval watcher (`autoAllow`)**, **persistent `workerId ↔ chatUrl` session tracking**, and **dual completion detection (`result.json` + `<<TASK_DONE>>`)**, your web model works autonomously inside its worktree while your local orchestrator reviews `git diff` and structured `resultJson`.

> **Account Safety & Risk-Control Notice**: Web UI automation is unofficial. Use it strictly for **low-frequency personal assistance** and **avoid using your primary Google / OpenAI account**. Both the relay and extension enforce **strict single concurrency (`concurrency = 1`)**, a **randomized 15–30s cooldown** (`GB_MIN_INTERVAL_MS=15000` + `GB_JITTER_MS=15000`), and a **default cap of 100 asks/day** (`GB_DAILY_LIMIT=100`).

---

## 1. Architecture

```text
Local Orchestrator Agent (Codex / Claude Code / Antigravity / Cursor)
  │  stdio MCP Tools:
  │    gemini_worker_submit / status / followup / list / cancel
  ▼
Local Stdio MCP Server (mcp/server.mjs, zero-dependency Node ESM)
  │  HTTP 127.0.0.1:8765 (/tasks, /workers, /ask, /probe, /status, /config, /remote-mcp/*)
  ▼
Local Relay + Local Web UI (relay/server.mjs + relay/task-store.mjs + relay/ui.html)
  ├── Local Web Management UI at http://127.0.0.1:8765/ (zero external deps)
  ├── Persistent state & hot-editable settings (.gemini-bridge/state.json)
  ├── Strictly serial pump (concurrency=1 + 15–30s randomized cooldown + daily quota)
  ├── Worker prompt contract (custom promptPrefix e.g. @workspace + resultFile + <<TASK_DONE>>)
  ├── Multimodal attachment validation & lazy base64 transport over loopback WebSocket
  └── One-click lifecycle control for Built-in Workspace MCP (remote-mcp/server.mjs)
  │  WebSocket (ws://127.0.0.1:8765/ws)
  ▼
Browser Extension (extension/background.js + extension/content.js, MV3)
  ├── Reuses existing Gemini / ChatGPT tabs; routes follow-ups back to saved chatUrl
  ├── Uploads local files via <input type="file"> DataTransfer (with paste/drop fallback)
  ├── Always-on autoAllow watcher: waits 1–2s and approves MCP permission cards ("Always allow" /
  │   "始终允许", or generic "Allow" / "允许" on two-button connector prompts; one-time-only buttons skipped)
  └── Dual completion check: extends tool-call gap tolerance until <<TASK_DONE>> appears
  │
  ▼
Logged-in Gemini / ChatGPT Web Session
  │  Custom MCP Connector (via cloudflared / Tailscale Funnel / ngrok HTTPS tunnel)
  ▼
Built-in Streamable HTTP Workspace MCP (remote-mcp/server.mjs, 127.0.0.1:8766)
  ├── Tools: list_dir, search_files, read_file, write_file, edit_file, run_command
  ├── Auth: Authorization: Bearer <token> (POST /mcp) or secret path (POST /s/<token>/mcp)
  └── Dynamic Worktree Sandbox Lock (reads state.json -> locks into active task's git worktree)
```

---

## 2. Repository Layout

```text
gemini-bridge/
├── extension/                # Chrome / Edge Manifest V3 extension
│   ├── manifest.json         # Supports gemini.google.com, chatgpt.com, chat.openai.com
│   ├── background.js         # Global serial lock, persisted daily quota/cooldown, chatUrl routing
│   ├── content.js            # Gemini & ChatGPT adapters, file upload, autoAllow, dual completion
│   └── popup.html / popup.js # Live connection status, daily quota & cooldown panel
├── relay/
│   ├── server.mjs            # Local HTTP API + WebSocket relay + Web UI + Workspace MCP lifecycle
│   ├── task-store.mjs        # Persistent worker/task/settings store & prompt contract wrapper
│   ├── ui.html               # Zero-dependency Local Web Management UI (served at /)
│   └── ws.mjs                # Zero-dependency RFC 6455 WebSocket server
├── remote-mcp/
│   ├── server.mjs            # Zero-dependency Streamable HTTP Workspace MCP server (port 8766)
│   └── tools.mjs             # 6 sandboxed workspace coding tools + dynamic worktree lock
├── mcp/
│   └── server.mjs            # Zero-dependency stdio JSON-RPC 2.0 MCP server (5 worker tools)
├── agent/
│   └── ask.mjs               # CLI client (async worker submit/status/followup + sync ask)
├── scripts/
│   └── setup.mjs             # One-shot cross-platform setup script (relay + Web UI + MCP + Skill)
├── tests/
│   ├── protocol-test.mjs     # Relay protocol, serial queue & rate-limit tests
│   ├── worker-test.mjs       # Async worker, chatUrl reuse, attachments & MCP stdio tests
│   ├── remote-mcp-test.mjs   # Built-in Workspace MCP, Web UI, config & worktree sandbox tests
│   └── e2e-chrome.mjs        # Real Chrome + local fixture E2E test
├── SKILL.md                  # Agent Skill (one-sentence setup + worker orchestration playbook)
├── start-relay.cmd           # Windows helper to launch relay
├── gemini-ask.cmd            # Windows CLI wrapper
├── LICENSE                   # MIT License
└── .gitignore
```

**Requirements**: **Node.js ≥ 18** (recommended ≥ 22; uses built-in `fetch` and `WebSocket`, **zero `npm install` needed**) and **Chrome or Edge**.

---

## 3. Quick Start

### Option 0: One-Sentence Agent Auto-Deployment (Fastest)

Clone the repository, then tell your local agent (Antigravity / Claude Code / Codex / Cursor):

> **"Deploy and enable gemini-bridge following `gemini-bridge/SKILL.md`."**

Your agent will run the zero-dependency bootstrap script [scripts/setup.mjs](scripts/setup.mjs) (verifies Node.js, starts the background relay & Local Web UI, merges `gemini-bridge-worker` into your MCP config, and installs `SKILL.md`), and guide you through the one-time browser extension load.

You can also run the setup script directly:
```bash
node scripts/setup.mjs --workspace /path/to/your/repo --prefix @workspace
```

---

### Manual 3-Step Setup

#### Step 1: Start the Local Relay & Open the Web UI
```bash
node relay/server.mjs
# On Windows, you can also run: start-relay.cmd
```

Open **`http://127.0.0.1:8765/`** in your browser to manage settings, monitor quota/tasks, and control the built-in Workspace MCP server.

You can also pass startup defaults via environment variables (or hot-edit them anytime from the Web UI):
```bash
# bash / zsh
GB_WORKSPACE_DIR="/path/to/repo" GB_PROMPT_PREFIX="@workspace" node relay/server.mjs

# PowerShell
$env:GB_WORKSPACE_DIR="C:\path\to\repo"; $env:GB_PROMPT_PREFIX="@workspace"; node relay/server.mjs
```

#### Step 2: Load the Browser Extension (One-Time)
1. Open `chrome://extensions` or `edge://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select this repository's `extension/` folder
4. Open and sign in to `https://gemini.google.com` (and/or `https://chatgpt.com`)

#### Step 3: Verify Connection
Click **Probe Gemini** / **Probe ChatGPT** in the Local Web UI (`http://127.0.0.1:8765/`), or run:
```bash
node agent/ask.mjs --status
node agent/ask.mjs --probe
# Optional for ChatGPT:
node agent/ask.mjs --probe --provider chatgpt
```

Confirm `extensionConnected` is `true` and `editor` is non-null (when the Gemini input box is empty, `sendButtons` may be `[]` until text is entered — that is normal).

---

## 4. Built-in Workspace MCP & Local Web UI (Self-Contained Autonomous Coding)

No third-party web MCP plugin is required. Gemini Bridge includes its own **Streamable HTTP Workspace MCP Server** (`remote-mcp/server.mjs`) that gives Gemini Web and ChatGPT Web safe, sandboxed access to your local workspace:

### Step-by-Step Setup

1. **Open the Local Web UI** at `http://127.0.0.1:8765/` and set your default **Workspace Root** (or pass `--workspace <dir>` / `GB_WORKSPACE_DIR`).
2. **Start Workspace MCP** with one click in the Web UI (or run `node remote-mcp/server.mjs` standalone).
   - Listens on `http://127.0.0.1:8766` by default.
   - Automatically generates and persists a random auth token in `.gemini-bridge/remote-mcp.json`.
3. **Expose over HTTPS** so Gemini Web / ChatGPT Web can reach your local MCP server:
   ```bash
   # Free instant HTTPS tunnel via Cloudflare Quick Tunnel (copyable from Web UI):
   cloudflared tunnel --url http://127.0.0.1:8766
   ```
   *(Alternatives: **Tailscale Funnel**, **ngrok**, or your own HTTPS reverse proxy.)*
4. **Register as a Custom MCP Connector** in Gemini Web or ChatGPT Web:
   - **Secret-path URL** (simplest for connectors without custom headers): `https://<your-tunnel-host>/s/<token>/mcp`
   - **Bearer auth endpoint**: `https://<your-tunnel-host>/mcp` with header `Authorization: Bearer <token>`
5. **Set your custom mention prefix (optional)**:
   - If your web session triggers connectors via `@mention` (e.g. `@workspace` or `@my-workspace` — whatever name you gave your connector), set **Default Prompt Prefix** in the Web UI (`http://127.0.0.1:8765/`), pass `GB_PROMPT_PREFIX`, or override per task with `promptPrefix` / `--prefix`.

### Exposed Workspace MCP Tools (6)

| Tool | Description |
| :--- | :--- |
| `list_dir` | List files/directories up to configurable depth (skips `.git` and `node_modules`) |
| `search_files` | Regex/substring search across UTF-8 text files inside the workspace |
| `read_file` | Read numbered file line ranges (1-based inclusive, bounded size) |
| `write_file` | Create or overwrite UTF-8 files inside the workspace (creates parent dirs) |
| `edit_file` | Exact string replacement inside a workspace file |
| `run_command` | Execute shell commands strictly inside the workspace root with timeout & output caps |

### Dynamic Git Worktree Sandbox Lock

Before every tool call, `remote-mcp/server.mjs` reads `.gemini-bridge/state.json`:
- When a task is **`running`** and has an assigned **`worktree`**, **all 6 tools are automatically locked inside that isolated `git worktree`** — the web model cannot read, modify, or run commands outside its worktree (symlink-safe validation returns `PATH_OUTSIDE_WORKSPACE` on escape attempts).
- When no task with a worktree is actively running, the root falls back to `GB_WORKSPACE_DIR` → Web UI `workspaceDir` → current working directory.

---

## 5. Connecting Your Local Agent (MCP, Skill & CLI)

### Option A: Local Stdio MCP Server (Recommended)

Add `gemini-bridge-worker` to your agent's MCP config (Antigravity `~/.gemini/config/mcp_config.json`, Cursor `~/.cursor/mcp.json`, etc.):

```json
{
  "mcpServers": {
    "gemini-bridge-worker": {
      "command": "node",
      "args": ["/absolute/path/to/gemini-bridge/mcp/server.mjs"],
      "env": {
        "GB_RELAY": "http://127.0.0.1:8765",
        "GB_PROMPT_PREFIX": "@workspace"
      }
    }
  }
}
```

*(You can omit `GB_PROMPT_PREFIX` here and manage the default prefix dynamically in the Local Web UI at `http://127.0.0.1:8765/`.)*

Or register via CLI for Claude Code / Codex:
```bash
claude mcp add gemini-bridge-worker -e GB_PROMPT_PREFIX=@workspace -- node /absolute/path/to/gemini-bridge/mcp/server.mjs
codex mcp add gemini-bridge-worker -- node /absolute/path/to/gemini-bridge/mcp/server.mjs
```

**Exposed Local MCP Tools (5)**:
* `gemini_worker_submit`: Submit an async task (`prompt`, optional `provider`: `"gemini" | "chatgpt"`, `attachments`: local file paths, `promptPrefix`, `createWorktree: true` for automatic `git worktree add`, `repo`, `worktree`, `branch`, `workerId`, `doneMarker`, `timeoutMs`).
* `gemini_worker_status`: Check task state (`queued / running / done / failed / blocked / cancelled`), `provider`, `geminiUrl`, `resultJson`, `uploadedAttachments`, `doneMarkerSeen`, `autoAllowed`, and full response text.
* `gemini_worker_followup`: Send a revision/follow-up to an existing `workerId` (also supports `attachments` and `promptPrefix`), automatically reusing its saved `provider`, `geminiUrl`, `worktree`, and `branch`.
* `gemini_worker_list`: List known workers and recent tasks.
* `gemini_worker_cancel`: Cancel a still-queued task by `taskId`.

### Option B: Install as an Agent Skill + Always-On Orchestrator Rule

1. Copy [SKILL.md](SKILL.md) to `~/.agents/skills/gemini-bridge/SKILL.md` (or `.agents/skills/gemini-bridge/SKILL.md` in your workspace) so your agent follows the full dispatch → poll → `git diff` verify → follow-up workflow automatically.
2. **Enforce "Local Agent Orchestrates, `gemini-bridge` Executes" (Recommended)**: Because skills load on demand, paste this short rule into your global or project `AGENTS.md` / `GEMINI.md` / `CLAUDE.md` so your local agent always delegates execution-heavy work to `gemini-bridge` first:

```markdown
## Subagent Delegation Rule (gemini-bridge)
- Treat yourself as the orchestrator: plan, dispatch, poll, review `git diff` / `resultJson`, and integrate.
- For execution-heavy tasks (multi-file coding, refactoring, test writing, deep research, multimodal image/PDF/audio/video analysis), prefer delegating to `gemini-bridge-worker` (`gemini_worker_submit` with `createWorktree: true` for code changes) instead of executing inline.
- Reuse the same `workerId` via `gemini_worker_followup` for revisions.
- Fall back to direct local execution only for trivial 1-line edits, if the relay/extension is offline, if `DAILY_LIMIT_EXCEEDED` is returned, or if the user explicitly asks you to do it locally.
```

### Option C: CLI Usage

```bash
# Async task with ChatGPT + local multimodal attachments (repeatable --file)
node agent/ask.mjs --submit --provider chatgpt --file ./screenshot.png --file ./spec.pdf "Compare the screenshot against the spec"

# Async coding task targeting a dedicated git worktree with a custom connector prefix
node agent/ask.mjs --submit --prefix @workspace --worktree /path/to/worktree "Add unit tests for auth.mjs"

# Check task status & structured resultJson
node agent/ask.mjs --task <taskId> --json

# Follow up in the exact same web conversation
node agent/ask.mjs --followup <workerId> "Fix the remaining edge case"

# List active workers
node agent/ask.mjs --workers

# Lightweight synchronous ask (reuses current chat by default)
node agent/ask.mjs "Explain Raft leader election in 3 bullet points"
```

---

## 6. Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GB_PORT` | `8765` | Local relay & Web UI port (binds strictly to `127.0.0.1`) |
| `GB_TOKEN` | *(empty)* | Optional auth token enforced on relay HTTP and WebSocket (can be entered in the Web UI) |
| `GB_MIN_INTERVAL_MS` | `15000` | Minimum cooldown between asks in milliseconds (hot-editable in Web UI) |
| `GB_JITTER_MS` | `15000` | Additional random jitter cap in milliseconds (default 15–30s total; hot-editable in Web UI) |
| `GB_DAILY_LIMIT` | `100` | Daily ask quota (`0` disables the cap; hot-editable in Web UI) |
| `GB_PROMPT_PREFIX` | *(empty)* | Optional first-line prefix auto-prepended to async tasks (e.g. `@workspace` or your custom connector name; hot-editable in Web UI) |
| `GB_WORKSPACE_DIR` | *(cwd)* | Default workspace root for Built-in Workspace MCP when no worktree task is running (hot-editable in Web UI) |
| `GB_REMOTE_HOST` | `127.0.0.1` | Listen host for Built-in Workspace MCP server (`remote-mcp/server.mjs`) |
| `GB_REMOTE_PORT` | `8766` | Listen port for Built-in Workspace MCP server |
| `GB_REMOTE_TOKEN` | *(auto)* | Optional static token for Workspace MCP; auto-generated & persisted in `.gemini-bridge/remote-mcp.json` when unset |
| `GB_TUNNEL_TOKEN` | *(empty)* | Optional Cloudflare Named Tunnel token (Pro mode for permanent custom domain; write-only in Web UI) |
| `GB_TUNNEL_PUBLIC_URL` | *(empty)* | Optional permanent HTTPS base URL (e.g. `https://mcp.yourdomain.com`) paired with `GB_TUNNEL_TOKEN` |
| `GB_CLOUDFLARED_BIN` | *(auto)* | Optional path to `cloudflared` binary (otherwise auto-detected from `PATH` or auto-downloaded into `.gemini-bridge/bin/`) |
| `GB_REMOTE_NO_AUTH` | *(unset)* | Set to `1` only for local debugging to disable Workspace MCP token auth |
| `GB_MAX_ATTACHMENTS` | `10` | Maximum files per request |
| `GB_MAX_FILE_MB` | `20` | Maximum size per attachment in MB |
| `GB_STATE_DIR` | `.gemini-bridge` | Directory for persisted `state.json`, `remote-mcp.json`, and `results/*.json` |

---

## 7. Running Tests

Tests run on isolated ports with temporary state directories and do not interfere with a running relay on `8765` or Workspace MCP on `8766`:

```bash
node tests/protocol-test.mjs
node tests/worker-test.mjs
node tests/remote-mcp-test.mjs
```

---

## License

[MIT](LICENSE)
