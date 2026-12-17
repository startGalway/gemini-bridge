# Gemini Bridge — Mount Gemini & ChatGPT Web as Async Subagents for Local Coding Agents

<p align="left">
  <img src="https://img.shields.io/badge/version-v0.3.0-2ea44f?style=for-the-badge" alt="Version" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/Dependencies-Zero-00bcd4?style=for-the-badge" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/MCP-Stdio%20Server-7c3aed?style=for-the-badge" alt="MCP Server" />
  <img src="https://img.shields.io/badge/Providers-Gemini%20%7C%20ChatGPT-4285F4?style=for-the-badge&logo=google&logoColor=white" alt="Providers" />
  <img src="https://img.shields.io/badge/Multimodal-Image%20%C2%B7%20PDF%20%C2%B7%20Audio%20%C2%B7%20Video-ff6f00?style=for-the-badge" alt="Multimodal" />
  <img src="https://img.shields.io/badge/Extension-Manifest%20V3-fbbc04?style=for-the-badge&logo=googlechrome&logoColor=black" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge" alt="License MIT" />
</p>

**English** | [简体中文](README.zh-CN.md)

**Gemini Bridge** is a zero-dependency local bridge and orchestration layer that turns your real logged-in **Gemini** (`gemini.google.com`) and **ChatGPT** (`chatgpt.com`) browser sessions into a standard **Local MCP Server**, **HTTP API**, and **CLI**—complete with **multimodal local file upload** (images, PDFs, audio, video, code) and **asynchronous subagent / worker scheduling** for local coding agents (Codex CLI, Claude Code, Antigravity, Cursor, Windsurf, etc.).

When your web session has a native remote MCP / tool connector enabled (such as `@webcodex` or any custom remote MCP connector), Gemini Bridge pairs it with an **always-on permission auto-approval watcher (`autoAllow`)**, **isolated Git worktrees**, **persistent `workerId ↔ chatUrl` session tracking**, and **dual completion detection (`result.json` + `<<TASK_DONE>>`)** so the web model can act as an autonomous coding subagent while your local orchestrator reviews `git diff` and structured results.

> **Account Safety & Risk-Control Notice**: Web UI automation is unofficial. Use it strictly for **low-frequency personal assistance** and **avoid using your primary Google / OpenAI account**. Both the relay and extension enforce **strict single concurrency (`concurrency = 1`)**, a **randomized 15–30s cooldown** (`GB_MIN_INTERVAL_MS=15000` + `GB_JITTER_MS=15000`), and a **default cap of 100 asks/day** (`GB_DAILY_LIMIT=100`).

---

## 1. Architecture

```text
Local Orchestrator Agent (Codex / Claude Code / Antigravity / Cursor)
  │  stdio MCP Tools:
  │    gemini_worker_submit / status / followup / list / cancel
  ▼
Local MCP Server (mcp/server.mjs, zero-dependency Node ESM)
  │  HTTP 127.0.0.1:8765 (/tasks, /workers, /ask, /probe, /status)
  ▼
Local Relay (relay/server.mjs + relay/task-store.mjs)
  ├── Persistent state (.gemini-bridge/state.json): workerId ↔ provider ↔ chatUrl ↔ worktree/branch
  ├── Strictly serial pump (concurrency=1 + 15–30s randomized cooldown + daily quota)
  ├── Worker prompt contract (optional GB_PROMPT_PREFIX=@webcodex + resultFile + <<TASK_DONE>>)
  ├── Multimodal attachment validation & lazy base64 transport over loopback WebSocket
  └── Loopback-only (127.0.0.1), never reads cookies, zero outbound network calls
  │  WebSocket (ws://127.0.0.1:8765/ws)
  ▼
Browser Extension (extension/background.js + extension/content.js, MV3)
  ├── Reuses existing Gemini / ChatGPT tabs; routes follow-ups back to saved chatUrl
  ├── Uploads local files via <input type="file"> DataTransfer (with paste/drop fallback)
  ├── Always-on autoAllow watcher: waits 1–2s and approves MCP permission cards — "始终允许" (always), or the generic "允许" / "Allow" on two-button prompts (e.g. Webcodex "search webcodex resources", "拒绝 / 允许"); one-time-only buttons are not auto-clicked
  └── Dual completion check: extends tool-call gap tolerance until <<TASK_DONE>> appears
  │
  ▼
Logged-in Gemini / ChatGPT Web Session ──(Native Tool Calling, e.g. @webcodex)──▶ Isolated Git Worktree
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
│   ├── server.mjs            # Local HTTP API + WebSocket relay + serial async task pump
│   ├── task-store.mjs        # Persistent worker/task store & prompt contract wrapper
│   └── ws.mjs                # Zero-dependency RFC 6455 WebSocket server
├── mcp/
│   └── server.mjs            # Zero-dependency stdio JSON-RPC 2.0 MCP server (5 worker tools)
├── agent/
│   └── ask.mjs               # CLI client (async worker submit/status/followup + sync ask)
├── scripts/
│   └── setup.mjs             # One-shot cross-platform setup script (relay + MCP + Skill)
├── tests/
│   ├── protocol-test.mjs     # Relay protocol, serial queue & rate-limit tests
│   ├── worker-test.mjs       # Async worker, chatUrl reuse, attachments & MCP stdio tests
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

Your agent will run the zero-dependency bootstrap script [scripts/setup.mjs](scripts/setup.mjs) (verifies Node.js, starts the background relay, merges `gemini-bridge-worker` into your MCP config, and installs `SKILL.md`), and guide you through the one-time browser extension load.

You can also run the setup script directly:
```bash
node scripts/setup.mjs --prefix @webcodex
```

---

### Manual 3-Step Setup

#### Step 1: Start the Local Relay
```bash
node relay/server.mjs
# On Windows, you can also run: start-relay.cmd
```

To automatically prepend `@webcodex` (or another web tool mention) to every async worker task:
```bash
# bash / zsh
GB_PROMPT_PREFIX="@webcodex" node relay/server.mjs

# PowerShell
$env:GB_PROMPT_PREFIX="@webcodex"; node relay/server.mjs
```

#### Step 2: Load the Browser Extension (One-Time)
1. Open `chrome://extensions` or `edge://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select this repository's `extension/` folder
4. Open and sign in to `https://gemini.google.com` (and/or `https://chatgpt.com`)

#### Step 3: Verify Connection
```bash
node agent/ask.mjs --status
node agent/ask.mjs --probe
# Optional for ChatGPT:
node agent/ask.mjs --probe --provider chatgpt
```

Confirm `extensionConnected` is `true` and `editor` is non-null (when the Gemini input box is empty, `sendButtons` may be `[]` until text is entered — that is normal).

---

## 4. Connecting Your Local Agent (MCP, Skill & CLI)

### Option A: Local MCP Server (Recommended)

Add `gemini-bridge-worker` to your agent's MCP config (Antigravity `~/.gemini/config/mcp_config.json`, Cursor `~/.cursor/mcp.json`, etc.):

```json
{
  "mcpServers": {
    "gemini-bridge-worker": {
      "command": "node",
      "args": ["/absolute/path/to/gemini-bridge/mcp/server.mjs"],
      "env": {
        "GB_RELAY": "http://127.0.0.1:8765",
        "GB_PROMPT_PREFIX": "@webcodex"
      }
    }
  }
}
```

Or register via CLI for Claude Code / Codex:
```bash
claude mcp add gemini-bridge-worker -e GB_PROMPT_PREFIX=@webcodex -- node /absolute/path/to/gemini-bridge/mcp/server.mjs
codex mcp add gemini-bridge-worker -- node /absolute/path/to/gemini-bridge/mcp/server.mjs
```

**Exposed MCP Tools (5)**:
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

# Async coding task targeting a dedicated git worktree
node agent/ask.mjs --submit --worktree /path/to/worktree "Add unit tests for auth.mjs"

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

## 5. Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GB_PORT` | `8765` | Local relay port (binds strictly to `127.0.0.1`) |
| `GB_TOKEN` | *(empty)* | Optional auth token enforced on both HTTP and WebSocket |
| `GB_MIN_INTERVAL_MS` | `15000` | Minimum cooldown between asks in milliseconds |
| `GB_JITTER_MS` | `15000` | Additional random jitter cap in milliseconds (default 15–30s total) |
| `GB_DAILY_LIMIT` | `100` | Daily ask quota (`0` disables the cap) |
| `GB_PROMPT_PREFIX` | *(empty)* | Optional first-line prefix auto-prepended to async tasks (e.g. `@webcodex`) |
| `GB_MAX_ATTACHMENTS` | `10` | Maximum files per request |
| `GB_MAX_FILE_MB` | `20` | Maximum size per attachment in MB |
| `GB_STATE_DIR` | `.gemini-bridge` | Directory for persisted `state.json` and `results/*.json` |

---

## 6. Running Tests

Tests run on isolated ports (`18765` / `18766`) with temporary state directories and do not interfere with a running relay on `8765`:

```bash
node tests/protocol-test.mjs
node tests/worker-test.mjs
```

---

## License

[MIT](LICENSE)
