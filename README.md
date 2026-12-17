# Gemini Bridge — Mount Gemini & ChatGPT Web as Async Subagents for Local Coding Agents

<p align="left">
  <img src="https://img.shields.io/badge/version-v0.5.0-2ea44f?style=for-the-badge" alt="Version" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/Dependencies-Zero-00bcd4?style=for-the-badge" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/MCP-Stdio%20%2B%20Streamable%20HTTP-7c3aed?style=for-the-badge" alt="MCP Server" />
  <img src="https://img.shields.io/badge/Auth-OAuth%202.0%20PKCE%20%7C%20Bearer-10b981?style=for-the-badge" alt="OAuth 2.0 PKCE" />
  <img src="https://img.shields.io/badge/Web%20UI-Local%20Console-0ea5e9?style=for-the-badge" alt="Local Web Console" />
  <img src="https://img.shields.io/badge/Providers-Gemini%20%7C%20ChatGPT-4285F4?style=for-the-badge&logo=google&logoColor=white" alt="Providers" />
  <img src="https://img.shields.io/badge/Multimodal-Image%20%C2%B7%20PDF%20%C2%B7%20Audio%20%C2%B7%20Video-ff6f00?style=for-the-badge" alt="Multimodal" />
  <img src="https://img.shields.io/badge/Extension-Manifest%20V3-fbbc04?style=for-the-badge&logo=googlechrome&logoColor=black" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge" alt="License MIT" />
</p>

**English** | [简体中文](README.zh-CN.md)

**Gemini Bridge** is a zero-dependency, **100% self-contained** local bridge and orchestration layer that turns your real logged-in **Gemini** (`gemini.google.com`) and **ChatGPT** (`chatgpt.com`) browser sessions into autonomous async subagents for local coding agents (Codex CLI, Claude Code, Antigravity, Cursor, Windsurf, etc.)—with **multimodal local file upload** (images, PDFs, audio, video, code), **isolated Git worktrees**, a **Built-in Streamable HTTP Workspace MCP Server with OAuth 2.0**, **Managed Cloudflare Tunnels**, and a **Local Web Management Console**.

### What's New in v0.5.0

1. **Built-in Zero-Dep OAuth 2.0 Server (`remote-mcp/oauth.mjs`)**:
   - Full **RFC 9728** (`/.well-known/oauth-protected-resource`), **RFC 8414** (`/.well-known/oauth-authorization-server`), **RFC 7591** Dynamic Client Registration (`POST /oauth/register`), interactive dark-mode consent screen (`/oauth/authorize`), and **PKCE S256** + refresh token issuance (`POST /oauth/token`).
   - Works out of the box with web connectors requiring **OAuth 2.0**, **Bearer Token** (`POST /mcp`), or **Secret Path URL** (`POST /s/<token>/mcp`).
2. **Live MCP Tool Audit Log & Diff Viewer (`http://127.0.0.1:8765/`)**:
   - Every Workspace MCP tool call (allowed, blocked, or failed) is logged to `.gemini-bridge/mcp-audit.jsonl` and streamed live in the Local Web Console (`GET /remote-mcp/audit`, `POST /remote-mcp/audit/clear`).
   - Click any entry to inspect arguments, exit codes, error details, and colorized unified **Diff Previews** for `edit_file` and `write_file`.
3. **One-Click Read-Only / Full-Access Safety Mode (`remoteMcpReadOnly` / `GB_REMOTE_READONLY=1`)**:
   - Instantly toggle write and shell protection from the Local Web Console without restarting.
   - In **Read-Only** mode, `write_file`, `edit_file`, and `run_command` are rejected with `READ_ONLY_MODE` (and recorded in the Audit Log), while `read_file`, `list_dir`, `search_files`, and `list_projects` remain available.
4. **Multi-Project Workspace Inventory (`GET/POST /projects` + 7th Tool `list_projects`)**:
   - Register, view (with live **Git branch badges**), activate (`POST /projects/:name/activate`), and remove (`DELETE /projects/:name`) multiple local repositories right from the Local Web Console.
   - Exposes a 7th Workspace MCP tool `list_projects` and an optional `project` selector on the 6 coding tools—while an actively running task's **`git worktree` lock always takes highest priority**.
5. **Managed Cloudflare Tunnel (Quick & Pro Named Mode)**:
   - Launch a zero-account **Quick Tunnel** (`trycloudflare.com`) in one click from the Web Console (auto-detects or auto-downloads `cloudflared` into `.gemini-bridge/bin/`), or configure a permanent **Pro Named Tunnel** with `GB_TUNNEL_TOKEN` and `GB_TUNNEL_PUBLIC_URL`.

Paired with the extension's **always-on permission auto-approval watcher (`autoAllow`)**, **persistent `workerId ↔ chatUrl` session tracking**, and **dual completion detection (`result.json` + `<<TASK_DONE>>`)**, your web model works autonomously inside its sandbox while your local orchestrator reviews `git diff`, the live Audit Log, and structured `resultJson`.

> **Account Safety & Risk-Control Notice**: Web UI automation is unofficial. Use it strictly for **low-frequency personal assistance** and **avoid using your primary Google / OpenAI account**. Both the relay and extension enforce **strict single concurrency (`concurrency = 1`)**, a **randomized 15–30s cooldown** (`GB_MIN_INTERVAL_MS=15000` + `GB_JITTER_MS=15000`), and a **default cap of 100 asks/day** (`GB_DAILY_LIMIT=100`).

---

## 1. Architecture

```text
Local Orchestrator Agent (Codex / Claude Code / Antigravity / Cursor)
  │  stdio MCP Tools:
  │    gemini_worker_submit / status / followup / list / cancel
  ▼
Local Stdio MCP Server (mcp/server.mjs, zero-dependency Node ESM)
  │  HTTP 127.0.0.1:8765 (/tasks, /workers, /ask, /probe, /status, /config, /projects/*, /remote-mcp/*)
  ▼
Local Relay + Local Web Console (relay/server.mjs + relay/task-store.mjs + relay/ui.html)
  ├── Local Web Management Console at http://127.0.0.1:8765/ (zero external deps)
  │     ├── Live status, quota bar, hot config, Read-Only / Full-Access toggle
  │     ├── Multi-Project Workspace Inventory (live Git branches + one-click Activate)
  │     ├── Live Workspace MCP Audit Log & colorized Diff Viewer
  │     └── Managed Cloudflare Tunnel (one-click Quick Tunnel or Pro Named Tunnel)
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
  │  Custom MCP Connector (Managed Cloudflare Quick/Named Tunnel, Tailscale Funnel, or ngrok HTTPS)
  ▼
Built-in Streamable HTTP Workspace MCP (remote-mcp/server.mjs + oauth.mjs + tools.mjs, 127.0.0.1:8766)
  ├── 7 Tools: list_dir, search_files, read_file, write_file, edit_file, run_command, list_projects
  ├── Auth: OAuth 2.0 (RFC 9728/8414/7591 + PKCE S256), Bearer Token (POST /mcp), or Secret Path (/s/<token>/mcp)
  ├── Safety: Dynamic Worktree Sandbox Lock (top priority) + Multi-Project selector + Read-Only Mode
  └── Audit: Real-time tool call & unified diff logging to .gemini-bridge/mcp-audit.jsonl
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
│   ├── server.mjs            # Local HTTP API + WebSocket relay + Web Console + Tunnel/MCP/Projects/Audit
│   ├── task-store.mjs        # Persistent worker/task/settings store & prompt contract wrapper
│   ├── ui.html               # Zero-dependency Local Web Management Console (served at /)
│   └── ws.mjs                # Zero-dependency RFC 6455 WebSocket server
├── remote-mcp/
│   ├── server.mjs            # Zero-dependency Streamable HTTP Workspace MCP server (port 8766)
│   ├── oauth.mjs             # Zero-dependency OAuth 2.0 server (RFC 9728/8414/7591 + PKCE S256)
│   └── tools.mjs             # 7 sandboxed workspace tools, worktree lock, Read-Only mode & diff audit
├── mcp/
│   └── server.mjs            # Zero-dependency stdio JSON-RPC 2.0 MCP server (5 worker tools)
├── agent/
│   └── ask.mjs               # CLI client (async worker submit/status/followup + sync ask)
├── scripts/
│   └── setup.mjs             # One-shot cross-platform setup script (relay + Web Console + MCP + Skill)
├── tests/
│   ├── protocol-test.mjs     # Relay protocol, serial queue & rate-limit tests
│   ├── worker-test.mjs       # Async worker, chatUrl reuse, attachments & MCP stdio tests
│   ├── remote-mcp-test.mjs   # Built-in Workspace MCP, Web UI, config & worktree sandbox tests
│   ├── v05-features-test.mjs # v0.5.0 OAuth 2.0 PKCE, Read-Only, Projects Inventory & Audit Diff tests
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

Your agent will run the zero-dependency bootstrap script [scripts/setup.mjs](scripts/setup.mjs) (verifies Node.js, starts the background relay & Local Web Console, merges `gemini-bridge-worker` into your MCP config, and installs `SKILL.md`), and guide you through the one-time browser extension load.

You can also run the setup script directly:
```bash
node scripts/setup.mjs --workspace /path/to/your/repo --prefix @workspace
```

---

### Manual 3-Step Setup

#### Step 1: Start the Local Relay & Open the Web Console
```bash
node relay/server.mjs
# On Windows, you can also run: start-relay.cmd
```

Open **`http://127.0.0.1:8765/`** in your browser to manage settings, monitor quota/tasks, register workspace projects, inspect the live MCP Audit Log, and control the built-in Workspace MCP server and Cloudflare Tunnel.

You can also pass startup defaults via environment variables (or hot-edit them anytime from the Web Console):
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
Click **Probe Gemini** / **Probe ChatGPT** in the Local Web Console (`http://127.0.0.1:8765/`), or run:
```bash
node agent/ask.mjs --status
node agent/ask.mjs --probe
# Optional for ChatGPT:
node agent/ask.mjs --probe --provider chatgpt
```

Confirm `extensionConnected` is `true` and `editor` is non-null (when the Gemini input box is empty, `sendButtons` may be `[]` until text is entered — that is normal).

---

## 4. Built-in Workspace MCP & Local Web Console (Self-Contained Autonomous Coding)

No third-party web MCP plugin is required. Gemini Bridge includes its own **Streamable HTTP Workspace MCP Server** (`remote-mcp/server.mjs`) with built-in **OAuth 2.0**, **Managed Cloudflare Tunnel**, **Read-Only Safety Mode**, **Multi-Project Inventory**, and a **Live Audit Log & Diff Viewer**:

### Step-by-Step Setup

1. **Open the Local Web Console** at `http://127.0.0.1:8765/` and set your default **Workspace Root** (or register multiple repositories in the **Project Inventory** panel and click **Activate**).
2. **Start Workspace MCP** with one click in the Web Console (or run `node remote-mcp/server.mjs` standalone).
   - Listens on `http://127.0.0.1:8766` by default.
   - Automatically generates and persists a random static token in `.gemini-bridge/remote-mcp.json`, and persists OAuth 2.0 clients/tokens in `.gemini-bridge/oauth.json`.
3. **Expose over HTTPS with Managed Cloudflare Tunnel**:
   - **Quick Tunnel (zero-account, one-click)**: Click **Start Tunnel** in the Web Console to launch an instant `https://<random>.trycloudflare.com` URL (auto-detects `cloudflared` from `PATH` or auto-downloads it into `.gemini-bridge/bin/`).
   - **Pro Named Tunnel (permanent custom domain)**: Configure `GB_TUNNEL_TOKEN` + `GB_TUNNEL_PUBLIC_URL` (via env or the Web Console) to keep a stable HTTPS URL such as `https://mcp.yourdomain.com`.
   - *(You can also run `cloudflared tunnel --url http://127.0.0.1:8766` manually, or use **Tailscale Funnel**, **ngrok**, or your own HTTPS reverse proxy.)*
4. **Register as a Custom MCP Connector** in Gemini Web or ChatGPT Web — choose whichever auth flow your connector supports:
   - **OAuth 2.0 (PKCE S256 + Dynamic Registration)**: Point the connector to `https://<your-tunnel-host>/mcp`. Unauthenticated requests return `401` with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`, guiding clients through `/.well-known/oauth-authorization-server` → `POST /oauth/register` → `/oauth/authorize` (interactive approval page) → `POST /oauth/token`.
   - **Secret-Path URL** (simplest when custom headers/OAuth are not needed): `https://<your-tunnel-host>/s/<token>/mcp`
   - **Bearer Token Endpoint**: `https://<your-tunnel-host>/mcp` with header `Authorization: Bearer <token>`
5. **Set your custom mention prefix (optional)**:
   - If your web session triggers connectors via `@mention` (e.g. `@workspace` or whatever name you gave your connector), set **Default Prompt Prefix** in the Web Console (`http://127.0.0.1:8765/`), pass `GB_PROMPT_PREFIX`, or override per task with `promptPrefix` / `--prefix`.

### Exposed Workspace MCP Tools (7)

| Tool | Description |
| :--- | :--- |
| `list_dir` | List files/directories up to configurable depth (skips `.git` and `node_modules`; optional `project`) |
| `search_files` | Regex/substring search across UTF-8 text files inside the workspace (optional `project`) |
| `read_file` | Read numbered file line ranges (1-based inclusive, bounded size; optional `project`) |
| `write_file` | Create or overwrite UTF-8 files inside the workspace (creates parent dirs; optional `project`; blocked in Read-Only mode) |
| `edit_file` | Exact string replacement inside a workspace file (optional `project`; blocked in Read-Only mode) |
| `run_command` | Execute shell commands strictly inside the workspace root with timeout & output caps (optional `project`; blocked in Read-Only mode) |
| `list_projects` | List registered workspace projects with existence status, live Git branch, active worktree, default workspace, and Read-Only state |

### Security Controls: Worktree Lock, Read-Only Mode, Multi-Project & Audit Log

- **Dynamic Git Worktree Sandbox Lock (Highest Priority)**: Before every tool call, `remote-mcp/server.mjs` reads `.gemini-bridge/state.json`. When a task is **`running`** and has an assigned **`worktree`**, **all tools are strictly locked inside that isolated `git worktree`** (symlink-safe validation returns `PATH_OUTSIDE_WORKSPACE` on escape attempts)—even if a `project` argument is passed.
- **Multi-Project Workspace Inventory**: Manage projects via the Web Console or Relay API (`GET /projects`, `POST /projects`, `POST /projects/:name/activate`, `DELETE /projects/:name`). When no worktree task is running, web models can inspect available repos via `list_projects` and target any registered repo via `{ "project": "<name>" }` without switching the default workspace.
- **One-Click Read-Only / Full-Access Safety Mode**: Toggle `remoteMcpReadOnly` live from the Web Console (or start with `GB_REMOTE_READONLY=1`). When enabled, `write_file`, `edit_file`, and `run_command` return `READ_ONLY_MODE` while read/search/list tools continue working—ideal for safe code review and architecture exploration.
- **Live Tool Audit Log & Diff Viewer**: Every tool call (including blocked Read-Only calls) is recorded to `.gemini-bridge/mcp-audit.jsonl` (capped to the latest 200 entries) and displayed live in the Web Console (`GET /remote-mcp/audit`, `POST /remote-mcp/audit/clear`) with expandable arguments, exit codes, and colorized unified diffs for `edit_file` and `write_file`.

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

*(You can omit `GB_PROMPT_PREFIX` here and manage the default prefix dynamically in the Local Web Console at `http://127.0.0.1:8765/`.)*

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
| `GB_PORT` | `8765` | Local relay & Web Console port (binds strictly to `127.0.0.1`) |
| `GB_TOKEN` | *(empty)* | Optional auth token enforced on relay HTTP and WebSocket (can be entered in the Web Console) |
| `GB_MIN_INTERVAL_MS` | `15000` | Minimum cooldown between asks in milliseconds (hot-editable in Web Console) |
| `GB_JITTER_MS` | `15000` | Additional random jitter cap in milliseconds (default 15–30s total; hot-editable in Web Console) |
| `GB_DAILY_LIMIT` | `100` | Daily ask quota (`0` disables the cap; hot-editable in Web Console) |
| `GB_PROMPT_PREFIX` | *(empty)* | Optional first-line prefix auto-prepended to async tasks (e.g. `@workspace` or your custom connector name; hot-editable in Web Console) |
| `GB_WORKSPACE_DIR` | *(cwd)* | Default workspace root for Built-in Workspace MCP when no worktree task is running (hot-editable in Web Console) |
| `GB_REMOTE_HOST` | `127.0.0.1` | Listen host for Built-in Workspace MCP server (`remote-mcp/server.mjs`) |
| `GB_REMOTE_PORT` | `8766` | Listen port for Built-in Workspace MCP server |
| `GB_REMOTE_TOKEN` | *(auto)* | Optional static token for Workspace MCP; auto-generated & persisted in `.gemini-bridge/remote-mcp.json` when unset |
| `GB_REMOTE_READONLY` | *(unset)* | Set to `1` to start Workspace MCP in Read-Only safety mode (blocks `write_file`, `edit_file`, `run_command`; hot-toggleable in Web Console) |
| `GB_TUNNEL_TOKEN` | *(empty)* | Optional Cloudflare Named Tunnel token (Pro mode for permanent custom domain; write-only in Web Console) |
| `GB_TUNNEL_PUBLIC_URL` | *(empty)* | Optional permanent HTTPS base URL (e.g. `https://mcp.yourdomain.com`) paired with `GB_TUNNEL_TOKEN` |
| `GB_CLOUDFLARED_BIN` | *(auto)* | Optional path to `cloudflared` binary (otherwise auto-detected from `PATH` or auto-downloaded into `.gemini-bridge/bin/`) |
| `GB_REMOTE_NO_AUTH` | *(unset)* | Set to `1` only for local debugging to disable Workspace MCP token & OAuth checks |
| `GB_MAX_ATTACHMENTS` | `10` | Maximum files per request |
| `GB_MAX_FILE_MB` | `20` | Maximum size per attachment in MB |
| `GB_STATE_DIR` | `.gemini-bridge` | Directory for persisted `state.json`, `remote-mcp.json`, `oauth.json`, `mcp-audit.jsonl`, and `results/*.json` |

---

## 7. Running Tests

Tests run on isolated ports with temporary state directories and do not interfere with a running relay on `8765` or Workspace MCP on `8766`:

```bash
node tests/protocol-test.mjs
node tests/worker-test.mjs
node tests/remote-mcp-test.mjs
node tests/v05-features-test.mjs
```

---

## License

[MIT](LICENSE)
