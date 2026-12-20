# Gemini Bridge (v0.5.2) — Mount Gemini, ChatGPT, Claude, DeepSeek, Kimi & Grok Web as Async Subagents & Local `/v1` Gateway

<p align="left">
  <img src="https://img.shields.io/badge/version-v0.5.2-2ea44f?style=for-the-badge" alt="Version v0.5.2" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/Dependencies-Zero-00bcd4?style=for-the-badge" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/MCP-Stdio%20%2B%20Streamable%20HTTP-7c3aed?style=for-the-badge" alt="MCP Server" />
  <img src="https://img.shields.io/badge/Gateway-OpenAI%20%26%20Anthropic%20%2Fv1-f59e0b?style=for-the-badge" alt="OpenAI & Anthropic /v1 Gateway" />
  <img src="https://img.shields.io/badge/Auth-OAuth%202.0%20PKCE%20%7C%20Bearer-10b981?style=for-the-badge" alt="OAuth 2.0 PKCE" />
  <img src="https://img.shields.io/badge/Web%20UI-Local%20Console-0ea5e9?style=for-the-badge" alt="Local Web Console" />
  <img src="https://img.shields.io/badge/Providers-Gemini%20%7C%20ChatGPT%20%7C%20Claude%20%7C%20DeepSeek%20%7C%20Kimi%20%7C%20Grok-4285F4?style=for-the-badge&logo=google&logoColor=white" alt="Providers: Gemini | ChatGPT | Claude | DeepSeek | Kimi | Grok" />
  <img src="https://img.shields.io/badge/Multimodal-Image%20%C2%B7%20PDF%20%C2%B7%20Audio%20%C2%B7%20Video-ff6f00?style=for-the-badge" alt="Multimodal" />
  <img src="https://img.shields.io/badge/Extension-Manifest%20V3-fbbc04?style=for-the-badge&logo=googlechrome&logoColor=black" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge" alt="License MIT" />
</p>

**English** | [简体中文](README.zh-CN.md)

**Gemini Bridge (`v0.5.2`)** is a zero-dependency, **100% self-contained** local bridge and orchestration layer that turns your real logged-in **Gemini**, **ChatGPT**, **Claude**, **DeepSeek**, **Kimi**, and **Grok** browser sessions into autonomous async subagents and a local `/v1` AI gateway for coding agents and IDEs (Antigravity, Claude Code, Codex CLI, Cursor, Cline, Continue, Windsurf)—with **zero cookie extraction**, a **Dedicated Managed Worker Browser (`~/.gemini-bridge/browser-profile`, 24/7 keepalive, zero CDP flags)**, a **Multi-Tab Concurrent Worker Pool (`maxConcurrency = 3`, human-tab non-hijacking, `/u/<N>/` Google multi-account inheritance)**, **multimodal local file upload**, **relay-managed Git worktrees**, a **Pluggable Web-to-Local Workspace MCP Architecture** (reuse external connectors like **`@webcodex`** or use the **Built-in Streamable HTTP Workspace MCP Server with OAuth 2.0**), **Managed Cloudflare Tunnels**, and a **Bilingual (`EN` / `中文`) Local Web Management Console**.

### What's New in v0.5.2

1. **Task-Level `readOnly: true` End-to-End Enforcement**:
   - Added optional boolean `readOnly` across `gemini_worker_submit`, `gemini_worker_followup`, `gemini_worker_status`, relay routes (`/ask`, `/tasks`, `/workers/:id/followup`), and WebSocket task dispatch (`readOnly` inherits across follow-ups unless overridden).
   - Rejects `readOnly: true` + `createWorktree: true` with `READ_ONLY_CONFLICT` (HTTP 400 in relay, error payload in MCP) and emits a strict read-only `[Worker Execution Contract]`.
   - **Hard enforcement on built-in Workspace MCP**: Concurrent scope-aware locking in `remote-mcp/tools.mjs` blocks `write_file`, `edit_file`, and `run_command` with `READ_ONLY_MODE` for any running `readOnly: true` task scope even when global `remoteMcpReadOnly` is `false`.
   - **Fail-closed extension `autoAllow`**: For external connectors (e.g., `@webcodex`), `extension/content.js` refuses mutating/ambiguous tool prompts and `deep_research_plan` cards when `readOnly: true`, allows only strictly safe read-only tools, prefers least-privilege `once` over `always`, and marks all sibling non-`deny` buttons in `autoAllowState.tried` so the persistent watcher cannot auto-click `Always allow` after `readOnlyCount` drops to `0`.
2. **Gemini DOM Code-Block Extraction & Bare `JSON{...}` Fallback Parser**:
   - Fixed `extension/content.js` Gemini `<code-block>` / `.code-block` / unlabeled-header DOM conversion to emit proper fenced ```` ```lang ```` Markdown (with preserved indentation) instead of concatenating header text (`JSON{...}`).
   - Added balanced-brace fallback extraction in `relay/task-store.mjs` for bare `JSON{...}` / `json\n{...}` immediately before `doneMarker` or at the end of a reply (while keeping fenced ```` ```json ```` blocks top priority).
3. **Relay Port Auto-Discovery, Linux `systemd --user` GUI Inheritance & Setup UX**:
   - `agent/ask.mjs` and `mcp/server.mjs` now auto-discover the active relay URL from `extension/relay-defaults.json` when `--relay`, `GB_RELAY`, and `GB_PORT` are unset (explicit flags/env still take precedence).
   - `scripts/daemon.mjs` generates an unquoted `WorkingDirectory=` (handling spaces and `%` escaping) and `PassEnvironment=DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR WAYLAND_DISPLAY` for clean GUI inheritance in `systemd --user`.
   - `scripts/setup.mjs` surfaces `externalMcpRecommendation` when a reachable external MCP (e.g. `@webcodex`) is detected and `linuxDisplayHint` when launching the worker browser without `DISPLAY`/`WAYLAND_DISPLAY`/`XAUTHORITY`.
   - Calibrated `SKILL.md` §0 policy (practical fast local read-only lookup exception), documented per-task `readOnly: true` (built-in vs external guarantees), dynamic port discovery, and Linux GUI troubleshooting.

### What's New in v0.5.1

1. **Dedicated Managed Worker Browser (`relay/browser.mjs`) & Multi-Tab Concurrent Worker Pool (`maxConcurrency = 3`)**:
   - **Dedicated Worker Browser Supervisor (`~/.gemini-bridge/browser-profile`)**: Auto-detects Edge, Chromium, Brave, or Chrome (`Edge -> Chromium -> Brave -> Chrome` in `auto` mode), launches an isolated `--user-data-dir` profile with `--load-extension` + anti-background-throttling flags (`--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--disable-backgrounding-occluded-windows`), optional `--start-minimized`, **24/7 Auto-Keepalive Watchdog**, and **Auto-Launch on Task**—**strictly WITHOUT `--remote-debugging-port`, `--enable-automation`, or `--headless`** so daily browsing stays completely untouched while Google & Cloudflare logins pass cleanly.
   - **Multi-Tab Concurrent Pool & Human-Tab Isolation**: Upgrades `tabPool: true` sessions from single-tab serial execution to **`maxConcurrency` parallel tasks (default `3`, configurable `1..8`)** backed by an LRU background tab pool (`maxPoolTabs`, default `6`, `1..12`). Uses a **two-stage staggered launch lock** (short per-provider launch gate released immediately on `gb-ask-submitted`, followed by parallel generation across background tabs; tasks sharing the same `workerId` still serialize cleanly on their bound tab), **never hijacks or navigates human-opened foreground/busy tabs**, and **automatically inherits Google `/u/<N>/` multi-account paths** (e.g. `https://gemini.google.com/u/1/app`).
   - **Web Console & CLI Controls**: Manage directly from the **`#workerBrowserPanel`** card in `http://127.0.0.1:8765/` (**Launch Worker Browser**, **Open Login Window**, **Stop Browser**, **Recycle Idle Tabs**) or via `npx gemini-bridge browser <start|stop|status>`, `npx gemini-bridge launch-browser`, and `setup.mjs --max-concurrency 3 --keepalive-browser`.
2. **Zero-Clone `npx gemini-bridge` CLI, Host Slash-Command Plugin, Daemon Service & Browser Helpers**:
   - Unified zero-dependency CLI (`npx gemini-bridge` / `scripts/cli.mjs`): `setup`, `browser start|stop|status`, `plugin install|uninstall|status` (generates Antigravity skills `~/.agents/skills/gb-*` and Claude Code `/gb*` slash commands + lightweight `haiku` forwarder agent `~/.claude/agents/gb-worker.md`), `daemon install|uninstall|status` (`systemd --user` on Linux, `launchd` on macOS, Windows startup helper), `launch-browser`, and `pack-extension` (pure Node `zlib` ZIP builder).
   - **Lazy Relay Autostart in `mcp/server.mjs`**: If the local relay is offline (`ECONNREFUSED` on loopback), the stdio MCP server automatically spawns `relay/server.mjs` detached in the background and completes the tool call seamlessly.
3. **Automatic Port Discovery (`extension/relay-defaults.json`) & Multi-Session Browser Pool across 6 Providers**:
   - Supports **6 Web Providers**: **Gemini** (`gemini.google.com`), **ChatGPT** (`chatgpt.com`), **Claude** (`claude.ai`), **DeepSeek** (`chat.deepseek.com`), **Kimi** (`kimi.com` / `kimi.moonshot.cn`), and **Grok** (`grok.com`).
   - If port `8765` is busy, `setup.mjs` automatically selects a free port and writes `extension/relay-defaults.json` so the MV3 extension connects with zero popup editing.
   - Multi-session pool (`Map<sessionId, ExtSession>`) keeps multiple Chrome/Edge profiles connected simultaneously and supports **Cross-Provider / Cross-Profile Auto-Failover** (`fallbackProviders`, recording `failoverHistory` when a session hits `RATE_LIMITED`, `MODEL_CAP_REACHED`, `AUTH_REQUIRED`, `CAPTCHA_REQUIRED`, or `NO_PROVIDER_TAB`).
4. **Event-Driven Callback (`wait: true` Default + `gemini_worker_wait`, 6 Stdio MCP Tools) & Real-Time Streaming Progress**:
   - `gemini_worker_submit` and `gemini_worker_followup` default to **`wait: true`**, blocking on the relay's zero-polling event callback (`GET /tasks/:id/wait`) and returning the finished result in a single MCP call; pass `wait: false` + `gemini_worker_wait` for parallel/batch queueing—**no manual `sleep` or polling loops ever needed**.
   - Live `task.progress` telemetry (`phase`, `thoughtSummary`, `textLen`, `partialText`) streams from the browser DOM over WebSocket to `GET /tasks/:id/stream` (SSE), `agent/ask.mjs --stream`, the Web Console, and MCP `notifications/progress`.
5. **Clean Non-Coding Prompt Contract, High-Fidelity Markdown/Artifacts & Mode/Model/Thinking Controls**:
   - Pure research, Q&A, and multimodal tasks omit `[Worker Execution Contract]` and local paths unless `worktree` / `createWorktree` / `requireResultFile: true` is used.
   - High-fidelity DOM-to-Markdown serializer preserves ```` ```lang ```` fenced code blocks, exact leading indentation, headings, lists, Markdown tables, and `[title](url)` links while returning structured `citations`, Canvas `artifacts`, and generated `images`.
   - Switch web **Model** (`Neon`, `Carbon`, `Hydrogen`, `pro`, `thinking`, `GPT-4o`, etc.), **Thinking Level** (`low`, `medium`, `high`, `auto`), and **Mode** (`deep_research`, `canvas`, `web_search`) per task—with automatic **Deep Research Plan Confirmation** (`"Start research"` / `"开始研究"`), structured `interactiveCard` detection (`NEEDS_INPUT` / `NEEDS_APPROVAL`), and `/probe` `health` scoring.
6. **Relay-Native Git Worktree Lifecycle Manager & Built-in OpenAI / Anthropic `/v1` Local IDE Gateway**:
   - Inspect, color-diff, merge, and clean up isolated worker branches via `GET /worktrees`, `GET /worktrees/:id/diff`, `POST /worktrees/:id/merge`, and `DELETE /worktrees/:id` (or in the Web Console **Git Worktrees** panel).
   - Built-in local HTTP gateway exposes **OpenAI-compatible** (`GET /v1/models`, `POST /v1/chat/completions` JSON + SSE) and **Anthropic-compatible** (`POST /v1/messages` JSON + SSE with `thinking` blocks, `POST /v1/messages/count_tokens`) endpoints with automatic multi-turn browser tab reuse:
     - Use **Stdio Worker MCP + Built-in Workspace MCP (`createWorktree: true`)** for autonomous multi-step coding, file editing, and test execution.
     - Use **Local `/v1` IDE Gateway** to pick web models directly inside IDE `/model` dropdowns (Cursor, Cline, Continue, Claude Code) for interactive chat, deep reasoning, and code review.
7. **Pluggable / Hybrid Web-to-Local MCP Mode (`@webcodex` External Compatible + Built-in `8766`) & Bilingual (`EN` / `中文`) Web Console**:
   - **3-Mode Pluggable Web-to-Local MCP**: Choose between **Built-in Workspace MCP** (`builtin`, port `8766`), **External MCP Compatible Mode** (`external` — 1-click reuse of existing third-party Web-to-Local connectors like **`@webcodex`**, `@filesystem`, or `@desktop-commander` with safe local MCP auto-discovery via `GET /connectors/detect`, smart `prefixScope: "coding" | "always"` so pure Q&A stays clean, and automatic inline ```` ```json ```` `resultJson` parsing for project-sandboxed external MCPs), or **Pure Web Chat** (`none`).
   - **Built-in `EN` / `中文` Web Console Language Switcher**: Instant zero-reload bilingual toggle (`#langSwitcher`) with `?lang=zh|en` query support, `localStorage` (`gb_ui_lang`) persistence, and browser locale auto-detection.
8. **Zero-Trust Loopback & Public Tunnel Security Hardening**:
   - Loopback HTTP relay enforces strict `Origin`, `Sec-Fetch-Site`, and `Content-Type: application/json` guards (`403 FORBIDDEN_ORIGIN` / `415 INVALID_CONTENT_TYPE`) plus WebSocket `/ws` `Origin` validation to block browser CSRF and cross-origin hijacking even when `GB_TOKEN` is unset.
   - Public tunnel OAuth consent (`/oauth/authorize`) requires constant-time **Workspace Owner Token** verification (`403 OWNER_TOKEN_REQUIRED`) on proxied/remote requests, and unauthenticated proxied `GET /health` scrubs host filesystem paths.

<details>
<summary><strong>What Was Introduced in v0.5.0 (Preserved Highlights)</strong></summary>

1. **Built-in Zero-Dep OAuth 2.0 Server (`remote-mcp/oauth.mjs`)**: Full RFC 9728, RFC 8414, RFC 7591 Dynamic Client Registration (`POST /oauth/register`), dark-mode consent screen (`/oauth/authorize`), and PKCE S256 + refresh tokens (`POST /oauth/token`), alongside Bearer Token (`POST /mcp`) and Secret Path (`POST /s/<token>/mcp`).
2. **Live MCP Tool Audit Log & Diff Viewer (`http://127.0.0.1:8765/`)**: Every Workspace MCP tool call is recorded to `.gemini-bridge/mcp-audit.jsonl` with expandable args, exit codes, and colorized unified diffs for `edit_file` and `write_file`.
3. **One-Click Read-Only / Full-Access Safety Mode (`remoteMcpReadOnly` / `GB_REMOTE_READONLY=1`)**: Hot-toggle write and shell protection without restarting (`write_file`, `edit_file`, `run_command` return `READ_ONLY_MODE`).
4. **Multi-Project Workspace Inventory (`GET/POST /projects` + 7th Tool `list_projects`)**: Register multiple local repos with live Git branch badges and one-click activation while active `git worktree` locks retain top priority.
5. **Managed Cloudflare Tunnel (Quick & Pro Named Mode)**: One-click zero-account `trycloudflare.com` Quick Tunnel (auto-downloads `cloudflared` if missing) or permanent Named Tunnel (`GB_TUNNEL_TOKEN` + `GB_TUNNEL_PUBLIC_URL`).

</details>

> **Account Safety & Risk-Control Notice**: Web UI automation is unofficial. Use it strictly for **low-frequency personal assistance** and **avoid using your primary accounts**. The relay and MV3 extension enforce **bounded multi-tab concurrency (`maxConcurrency = 3` default, `1..8`, with same-`workerId` serialization and legacy `1x` fallback)**, a **two-stage staggered launch gate + randomized cooldown** (`GB_MIN_INTERVAL_MS=15000` + `GB_JITTER_MS=15000`), and a **default cap of 100 asks/day** (`GB_DAILY_LIMIT=100`).

---

## 1. Architecture

```text
Local Orchestrator Agent / IDE (Antigravity / Claude Code / Codex / Cursor / Cline / Continue)
  │
  ├── [Autonomous Subagent Mode] Stdio MCP (6 tools, default wait:true + notifications/progress)
  │     └── mcp/server.mjs (lazy relay autostart on ECONNREFUSED)
  │
  └── [IDE /model Chat & Review Mode] OpenAI & Anthropic Local Gateway
        └── /v1/models, /v1/chat/completions (SSE), /v1/messages (SSE + thinking blocks)
  │
  ▼  HTTP 127.0.0.1:8765 (Zero-Trust Origin / Sec-Fetch-Site / JSON CSRF Guard)
Local Relay + Worker Browser Supervisor + Worktree Manager + /v1 Gateway (relay/server.mjs + browser.mjs + worktree.mjs + gateway.mjs)
  ├── Local Web Management Console at http://127.0.0.1:8765/ (relay/ui.html, zero external deps, EN / 中文 language switcher)
  │     ├── Dedicated Worker Browser & Multi-Tab Pool Panel (#workerBrowserPanel: 24/7 keepalive, login window, slot meter, tab recycling)
  │     ├── Multi-Session Browser Pool, 6 Providers, Model/Thinking/Mode & Live Streaming Progress
  │     ├── Pluggable Web-to-Local MCP Mode Switcher (Built-in 8766 · External @webcodex · Pure Web Chat)
  │     ├── Relay-Native Git Worktrees Panel (live diff viewer, 1-click merge & cleanup)
  │     ├── Multi-Project Inventory, Read-Only Safety Toggle & Live MCP Audit Diff Viewer
  │     └── Managed Cloudflare Tunnel & Local /v1 IDE Gateway Quick-Connect Card
  ├── Dedicated Worker Browser Supervisor (~/.gemini-bridge/browser-profile, Edge/Chromium/Brave/Chrome, zero CDP flags)
  ├── Multi-Slot Concurrent Scheduler (maxConcurrency=3, staggered launch lock) + Cross-Provider Failover (fallbackProviders)
  ├── Event-Driven Wait (/tasks/:id/wait) & Live SSE Progress Stream (/tasks/:id/stream)
  └── Adaptive Prompt Contract (clean prompt for Q&A/research; worktree contract for coding)
  │
  ▼  WebSocket ws://127.0.0.1:8765/ws (auto-discovered via extension/relay-defaults.json)
Browser Extension (extension/background.js + extension/content.js, Manifest V3)
  ├── 6 Web Providers: Gemini · ChatGPT · Claude · DeepSeek · Kimi · Grok
  ├── Multi-Tab Worker Pool (maxPoolTabs=6 LRU, human-tab non-hijacking, Google /u/<N>/ account inheritance, gb-ask-submitted two-stage lock)
  ├── Model / Thinking-Level / Mode (deep_research · canvas · web_search) UI Switcher
  ├── High-Fidelity HTML→Markdown (```lang code fences, tables, citations, Canvas artifacts, images)
  ├── Live task.progress telemetry (phase, thoughtSummary, partialText) + /probe health scoring
  └── Always-on autoAllow (MCP permission cards + Deep Research "Start research" plan confirmation)
  │
  ▼  Custom MCP Connector (Cloudflare Quick/Named Tunnel, Tailscale Funnel, or ngrok HTTPS)
Built-in Streamable HTTP Workspace MCP (remote-mcp/server.mjs + oauth.mjs + tools.mjs, 127.0.0.1:8766)
  ├── 7 Tools: list_dir, search_files, read_file, write_file, edit_file, run_command, list_projects
  ├── Auth: OAuth 2.0 PKCE S256 (+ Public Tunnel Owner Token verification), Bearer, or /s/<token>/mcp
  ├── Safety: Dynamic Worktree Sandbox Lock (top priority) + Multi-Project selector + Read-Only Mode
  └── Audit & Privacy: Real-time diff audit (.gemini-bridge/mcp-audit.jsonl) + proxied /health scrubbing
```

---

## 2. Repository Layout

```text
gemini-bridge/
├── package.json              # Zero-dependency ESM package ("dependencies": {}) & `gemini-bridge` bin
├── .github/workflows/ci.yml  # Cross-OS GitHub Actions CI (Ubuntu/macOS/Windows, Node 22, zero npm install)
├── extension/                # Chrome / Edge / Brave / Chromium Manifest V3 extension (v0.5.2)
│   ├── manifest.json         # 6 providers: Gemini, ChatGPT, Claude, DeepSeek, Kimi, Grok
│   ├── relay-defaults.json   # Auto-discovered relay WebSocket URL written by setup.mjs
│   ├── background.js         # Multi-tab worker pool (LRU, /u/<N>/ inheritance, human-tab isolation, two-stage lock)
│   ├── content.js            # Declarative adapters, isGenerating ping, gb-ask-submitted signal, Markdown/artifacts, autoAllow
│   └── popup.html / popup.js # Live connection status, managed worker tabs counter, 1-click idle tab cleanup & quota panel
├── relay/
│   ├── server.mjs            # Local HTTP API + multi-slot WS scheduler + Worker Browser API + CSRF guard + SSE + MCP/Audit
│   ├── browser.mjs           # Zero-dep Dedicated Worker Browser supervisor (~/.gemini-bridge/browser-profile & watchdog)
│   ├── task-store.mjs        # Persistent worker/task/settings store, bounded retention & adaptive prompt contract
│   ├── worktree.mjs          # Relay-native Git worktree lifecycle manager (create, list, diff, merge, remove)
│   ├── gateway.mjs           # OpenAI (/v1/chat/completions, /v1/models) & Anthropic (/v1/messages) gateway
│   ├── ui.html               # Zero-dependency Bilingual (EN / 中文) Local Web Management Console (served at /)
│   └── ws.mjs                # Zero-dependency RFC 6455 WebSocket server
├── remote-mcp/
│   ├── server.mjs            # Streamable HTTP Workspace MCP server (port 8766, proxied /health scrubbing)
│   ├── oauth.mjs             # OAuth 2.0 server (RFC 9728/8414/7591 + PKCE S256 + Tunnel Owner Token check)
│   └── tools.mjs             # 7 sandboxed workspace tools, worktree lock, Read-Only mode & diff audit
├── mcp/
│   └── server.mjs            # Stdio JSON-RPC 2.0 MCP server (6 worker tools, lazy autostart, live progress)
├── agent/
│   └── ask.mjs               # CLI client (--wait, --stream, --mode, --model, --thinking-level, --fallback, --worktrees)
├── scripts/
│   ├── cli.mjs               # Unified `gemini-bridge` CLI (setup, browser, plugin, daemon, launch-browser, pack-extension)
│   ├── setup.mjs             # Auto-port bootstrap (relay + --max-concurrency + --keepalive-browser + MCP + SKILL.md)
│   ├── plugin-install.mjs    # 1-command Antigravity & Claude Code slash-command + haiku subagent installer
│   └── daemon.mjs            # Cross-platform background service manager (systemd / launchd / Windows startup)
├── tests/
│   ├── protocol-test.mjs     # Relay protocol, serial queue & rate-limit tests
│   ├── worker-test.mjs       # Async worker, chatUrl reuse, attachments & MCP stdio tests
│   ├── remote-mcp-test.mjs   # Built-in Workspace MCP, Web UI, config & worktree sandbox tests
│   ├── v05-features-test.mjs # OAuth 2.0 PKCE, Read-Only, Projects Inventory & Audit Diff tests
│   ├── v051-ux-test.mjs      # Auto-port discovery, wait:true callback, clean prompt & model/thinking tests
│   ├── v051-roadmap-test.mjs # Security CSRF/OAuth, multi-session failover, SSE, /worktrees, /v1 & CLI tests
│   └── e2e-chrome.mjs        # Real Chrome + local fixture E2E test
├── SKILL.md                  # Agent Skill (one-sentence setup + orchestrator-first delegation playbook)
├── start-relay.cmd           # Windows helper to launch relay
├── gemini-ask.cmd            # Windows CLI wrapper
├── LICENSE                   # MIT License
└── .gitignore
```

**Requirements**: **Node.js ≥ 18** (recommended ≥ 22; uses built-in `fetch`, `WebSocket`, and `zlib`, **zero `npm install` needed**) and **Chrome, Edge, Brave, or Chromium**.

---

## 3. Quick Start

### Option 0: Zero-Clone `npx gemini-bridge` Onboarding (Fastest)

Run directly via `npx` (or from a local clone via `node scripts/cli.mjs`):

```bash
# 1. Auto-discover a free port, start the relay (3 concurrent tab slots + 24/7 managed worker browser), and register MCP + SKILL.md
npx gemini-bridge setup --workspace /path/to/your/repo --prefix @workspace --max-concurrency 3 --keepalive-browser

# 2. Check or control the Dedicated Managed Worker Browser (~/.gemini-bridge/browser-profile, zero CDP flags!)
npx gemini-bridge browser status
npx gemini-bridge browser start --browser auto --minimized
# First-time login? Pop up a visible window (or click "Open Login Window" in http://127.0.0.1:8765/):
npx gemini-bridge launch-browser --provider gemini

# 3. (Optional) Install 1-click `/gb*` slash commands & lightweight subagents for Antigravity & Claude Code
npx gemini-bridge plugin install

# 4. (Optional) Persist the relay across OS reboots (systemd --user / launchd / Windows startup)
npx gemini-bridge daemon install
```

You can also tell your local coding agent in one sentence:

> **"Deploy and enable gemini-bridge following `SKILL.md`."**

---

### Manual 3-Step Setup

#### Step 1: Bootstrap or Start the Local Relay
```bash
node scripts/setup.mjs --workspace /path/to/repo --prefix @workspace
# Or run the relay directly in the foreground:
node relay/server.mjs
```
- If port `8765` is occupied by another service, `setup.mjs` automatically picks an open port and writes `extension/relay-defaults.json` so the browser extension discovers it automatically.
- Open the **Local Web Console** URL printed by `setup.mjs` (default **`http://127.0.0.1:8765/`**); the console auto-detects your browser locale and provides an instant **EN / 中文** switcher in the top header (persisted in `localStorage`).

#### Step 2: Load the Browser Extension (or Launch Dedicated Profile)
- Either run `node scripts/cli.mjs launch-browser --provider gemini`, **or** load unpacked once in your main browser:
  1. Open `chrome://extensions` or `edge://extensions` and enable **Developer mode**.
  2. Click **Load unpacked** and select `extension/` (or build a clean zip via `npm run pack:extension`).
  3. Sign in to any supported provider: `gemini.google.com`, `chatgpt.com`, `claude.ai`, `chat.deepseek.com`, `kimi.com`, or `grok.com`.

#### Step 3: Verify Connection & UI Health
Click **Probe** in the Local Web Console or run:
```bash
node agent/ask.mjs --status
node agent/ask.mjs --probe --provider gemini
node agent/ask.mjs --probe-models
```
Confirm `extensionConnected: true`, `editor` is non-null, and `health.status` is `"ok"`.

---

## 4. Pluggable Web-to-Local MCP (`@webcodex` External or Built-in Workspace MCP) & Bilingual Web Console

Gemini Bridge features a **Pluggable / Hybrid Web-to-Local MCP Architecture** controlled directly from the **Bilingual (`EN` / `中文`) Local Web Console** (`http://127.0.0.1:8765/`, with `localStorage` persistence and browser locale auto-detection), `scripts/setup.mjs`, or per-task parameters:

### Mode A: Reuse an Existing Third-Party External MCP Connector (e.g. `@webcodex`, `@filesystem`, `@desktop-commander`)

If you already connected a third-party Web-to-Local MCP connector such as **`@webcodex`** in Gemini / ChatGPT / Claude Web, you can reuse it in **1 click** without running a second tunnel:

1. In the **Web-to-Local MCP Mode** panel of `http://127.0.0.1:8765/`, select **External MCP (e.g. `@webcodex`)**—or click any auto-discovered chip from `GET /connectors/detect` (which safely scans local MCP server names & loopback health without reading tokens)—and set **Connector Prefix Scope** to **`Coding / File Tasks Only` (`coding`)** or **`All Tasks` (`always`)**, or configure via CLI:
   ```bash
   node scripts/setup.mjs --connector @webcodex --prefix-scope coding
   ```
2. Submit coding tasks targeting any local project directory or git worktree (`connector: "@webcodex"`, `projectDir: "/path/to/repo"`, `codingTask: true`, or `--connector @webcodex --project-dir /path/to/repo --coding`).
   - With `prefixScope: "coding"`, pure Q&A and Deep Research prompts stay 100% clean (no `@webcodex` prepended), while coding/file tasks automatically prepend `@webcodex` and use an external-sandbox-compatible `[Worker Execution Contract]` that parses the inline ```` ```json ```` summary block into `task.resultJson` without writing outside the project root!
   - The browser extension's `autoAllow` engine automatically approves external MCP tool permission cards (including `webcodex` tools).

### Mode B: Built-in Zero-Dep Streamable HTTP Workspace MCP (`remote-mcp/server.mjs`, Port `8766`)

If you want an out-of-the-box zero-dependency solution, Gemini Bridge ships its own **Streamable HTTP Workspace MCP Server** (`remote-mcp/server.mjs`) with **OAuth 2.0 PKCE**, **Managed Cloudflare Tunnel**, **Read-Only Safety Mode**, **Multi-Project Inventory**, and a **Live Audit Log & Diff Viewer**:

1. **Open the Local Web Console** (`http://127.0.0.1:8765/`) and configure your **Workspace Root** or register multiple repos in **Project Inventory**.
2. **Start Workspace MCP** (`http://127.0.0.1:8766` by default; static token persisted in `.gemini-bridge/remote-mcp.json`, OAuth state in `.gemini-bridge/oauth.json`).
3. **Expose over HTTPS**:
   - Click **Start Tunnel** for a zero-account Cloudflare **Quick Tunnel** (`https://<random>.trycloudflare.com`), or configure `GB_TUNNEL_TOKEN` + `GB_TUNNEL_PUBLIC_URL` for a permanent **Pro Named Tunnel** (Tailscale Funnel / ngrok also work).
4. **Connect in Gemini / ChatGPT / Claude Web**:
   - **OAuth 2.0 (PKCE S256 + Dynamic Registration)**: `https://<your-tunnel-host>/mcp`.
     - **Public Tunnel Owner Verification (`v0.5.1`)**: When `/oauth/authorize` is accessed through a public tunnel/proxy, you must enter the **Workspace Owner Token** (shown in your Local Web Console) on the consent screen so third parties who discover your tunnel URL can never self-authorize!
   - **Secret-Path URL**: `https://<your-tunnel-host>/s/<token>/mcp`
   - **Bearer Token**: `https://<your-tunnel-host>/mcp` with `Authorization: Bearer <token>`

### Exposed Workspace MCP Tools (7)

| Tool | Description |
| :--- | :--- |
| `list_dir` | List files/directories up to configurable depth (skips `.git` and `node_modules`; optional `project`) |
| `search_files` | Regex/substring search across UTF-8 text files inside the workspace (optional `project`) |
| `read_file` | Read numbered file line ranges (1-based inclusive, bounded size; optional `project`) |
| `write_file` | Create or overwrite UTF-8 files inside the workspace (blocked in Read-Only mode) |
| `edit_file` | Exact string replacement inside a workspace file with unified diff audit logging (blocked in Read-Only mode) |
| `run_command` | Execute shell commands strictly inside the workspace root with timeout & output caps (blocked in Read-Only mode) |
| `list_projects` | List registered workspace projects with existence status, live Git branch, active worktree, default workspace, and Read-Only state |

---

## 5. Connecting Your Local Agent & IDE (Stdio MCP, Skill, `/v1` Gateway & CLI)

### Choosing the Right Integration Mode

| Workflow | Recommended Interface | Why |
| :--- | :--- | :--- |
| **Autonomous multi-step coding, refactoring & test fixing** | **Stdio MCP (`gemini-bridge-worker`) + Built-in Workspace MCP (`createWorktree: true`)** | Runs in an isolated `git worktree`, locks file/shell tools to that branch, auto-approves connector cards, and lets you diff/merge cleanly via `/worktrees`. |
| **Deep Research, Canvas artifacts & multimodal file review** | **Stdio MCP (`mode: "deep_research"` / `attachments`) or CLI (`--stream`)** | Clean non-coding prompt, auto-clicks Deep Research `"Start research"` plan cards, streams live `thoughtSummary` + `partialText`, and extracts Markdown `citations` & `artifacts`. |
| **IDE `/model` dropdown chat, reasoning & inline review** | **Local `/v1` OpenAI & Anthropic Gateway (`http://127.0.0.1:8765/v1`)** | Drop-in `/v1/chat/completions` & `/v1/messages` SSE streaming for Cursor, Cline, Continue, and Claude Code with automatic multi-turn tab reuse. |

### Option A: Local Stdio MCP Server (6 Tools + Lazy Relay Autostart)

`npx gemini-bridge setup` registers this automatically, or add it manually to your MCP config (Antigravity `~/.gemini/config/mcp_config.json`, Cursor `~/.cursor/mcp.json`, Claude Code, Codex):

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

**Exposed Local Stdio MCP Tools (6)**:
- `gemini_worker_submit`: Submit a task (`prompt`, `wait`: **default `true`** event-driven callback, `provider`: `"gemini" | "chatgpt" | "claude" | "deepseek" | "kimi" | "grok"`, `fallbackProviders`: `["chatgpt", "claude"]`, `model`: e.g. `"Neon" | "Carbon" | "Hydrogen" | "pro" | "thinking" | "GPT-4o"`, `thinkingLevel`: `"low" | "medium" | "high" | "auto"`, `mode`: `"default" | "deep_research" | "canvas" | "web_search"`, `attachments`, `createWorktree`, `repo`, `worktree`, `branch`, `requireResultFile`, `promptPrefix`, `workerId`, `newChat`, `timeoutMs`).
- `gemini_worker_wait`: Zero-polling event-driven wait (`taskId`, optional `timeoutMs`) for tasks submitted with `wait: false`; streams live MCP `notifications/progress` (`phase`, `thoughtSummary`, `textLen`, `partialText`).
- `gemini_worker_status`: Non-blocking point-in-time snapshot (`status`, `progress`, `activeModel`, `activeThinkingLevel`, `mode`, `failoverHistory`, `citations`, `artifacts`, `images`, `interactiveCard`, `resultJson`, `text`).
- `gemini_worker_followup`: Continue in the exact same `workerId` browser chat (`wait`: **default `true`**, inherits `provider`, `geminiUrl`, `worktree`, `model`, `thinkingLevel`, and `mode` unless overridden).
- `gemini_worker_list`: List known workers and recent tasks.
- `gemini_worker_cancel`: Cancel a queued task by `taskId`.

### Option B: Host Slash-Command Plugin & Always-On Orchestrator Rule

Run `npx gemini-bridge plugin install` to install `/gb`, `/gb-gemini`, `/gb-chatgpt`, and `/gb-research` skills/commands (plus Claude Code's `haiku`-backed `gb-worker` context-saving subagent), and paste this rule into your `AGENTS.md` / `GEMINI.md` / `CLAUDE.md`:

```markdown
## Subagent Delegation Rule (gemini-bridge v0.5.2)
- Act as the orchestrator: break down requirements, dispatch to `gemini-bridge-worker`, review `git diff` / `resultJson` / `citations`, and integrate.
- For execution-heavy work (multi-file coding, refactoring, test generation, Deep Research, multimodal image/PDF/audio/video analysis), prefer calling `gemini_worker_submit` (`createWorktree: true` for code edits; `mode: "deep_research"` for deep web research).
- Event-driven waiting (NEVER sleep or poll in a loop!): `gemini_worker_submit` and `gemini_worker_followup` default to `wait: true` and return the finished result in a single call. For parallel/batch queueing, pass `wait: false` and await completion with `gemini_worker_wait`.
- Reuse the same `workerId` via `gemini_worker_followup` for iterative revisions.
- Fall back to direct local execution only for trivial 1-line edits, if all providers are offline/rate-limited (`DAILY_LIMIT_EXCEEDED`), or when the user explicitly requests local execution.
```

### Option C: Built-in Local OpenAI & Anthropic `/v1` IDE Gateway

Point any OpenAI- or Anthropic-compatible client to your local relay (`http://127.0.0.1:8765`, passing `GB_TOKEN` as `Authorization: Bearer <token>` or `x-api-key` if configured):

- **List Available Web Models**: `GET http://127.0.0.1:8765/v1/models`
- **OpenAI Chat Completions (Cursor / Cline / Continue)**: `POST http://127.0.0.1:8765/v1/chat/completions` (supports `stream: true` live SSE token deltas)
- **Anthropic Messages API**: `POST http://127.0.0.1:8765/v1/messages` (supports `stream: true` SSE with `thinking` blocks from `thoughtSummary`, plus `POST /v1/messages/count_tokens`)

### Option D: CLI Usage (`npx gemini-bridge` & `agent/ask.mjs`)

```bash
# Single-call coding worker with auto-worktree, failover & live streaming progress
node agent/ask.mjs --submit --wait --stream --provider gemini --fallback chatgpt,claude \
  --model Neon --thinking-level high --prefix @workspace \
  --worktree /path/to/worktree "Implement OAuth token rotation and run unit tests"

# Deep Research with automatic "Start research" plan confirmation & high-fidelity Markdown citations
node agent/ask.mjs --submit --wait --stream --provider gemini --mode deep_research \
  "Compare WebTransport vs WebSocket tail latency across mobile networks with citations"

# Multimodal review on Claude or ChatGPT
node agent/ask.mjs --submit --wait --provider claude --file ./ui.png --file ./spec.pdf \
  "List every UI discrepancy against the specification"

# Inspect relay-managed Git worktrees (or diff/merge/delete in the Web Console)
node agent/ask.mjs --worktrees

# Manage the Dedicated Worker Browser & recycle idle background pool tabs
npx gemini-bridge browser status
npx gemini-bridge browser start --browser edge --minimized --keepalive
npx gemini-bridge browser stop

# Package the MV3 extension into a clean distributable ZIP
npx gemini-bridge pack-extension --out ./dist/gemini-bridge-extension.zip
```

---

## 6. Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GB_PORT` | `8765` | Local relay, Web Console & `/v1` Gateway port (binds strictly to `127.0.0.1`) |
| `GB_TOKEN` | *(empty)* | Optional auth token enforced on relay HTTP, `/v1` Gateway (`Bearer` / `x-api-key`), and WebSocket |
| `GB_MIN_INTERVAL_MS` | `15000` | Cooldown / staggered launch interval base in ms (hot-editable in Web Console) |
| `GB_JITTER_MS` | `15000` | Additional random jitter cap in ms (hot-editable in Web Console) |
| `GB_MAX_CONCURRENCY` | `3` | Max concurrent in-flight tasks per `tabPool`-enabled browser session (`1..8`, hot-editable in Web Console) |
| `GB_MAX_POOL_TABS` | `6` | Max extension-created background worker tabs retained before LRU idle recycling (`1..12`, hot-editable) |
| `GB_BROWSER_BIN` | *(auto)* | Optional explicit browser binary path for Dedicated Worker Browser (`Edge -> Chromium -> Brave -> Chrome`) |
| `GB_BROWSER_PROFILE_DIR` | `~/.gemini-bridge/browser-profile` | Isolated `--user-data-dir` for Dedicated Worker Browser (`0700` on POSIX, zero CDP flags) |
| `GB_WORKER_BROWSER_KEEPALIVE` | *(unset)* | Set to `1` to auto-start and 24/7 respawn the Dedicated Worker Browser on crash/close |
| `GB_WORKER_BROWSER_AUTOLAUNCH` | *(unset)* | Set to `1` to auto-launch the Worker Browser on demand when a task arrives with 0 sessions |
| `GB_DAILY_LIMIT` | `100` | Daily ask quota (`0` disables the cap; hot-editable in Web Console) |
| `GB_MAX_TASKS` | `500` | Bounded task history retention cap (prunes oldest terminal tasks & `.gemini-bridge/results/<id>.json`) |
| `GB_PROMPT_PREFIX` | *(empty)* | Optional first-line connector prefix (e.g. `@workspace`; hot-editable in Web Console) |
| `GB_WORKSPACE_DIR` | *(cwd)* | Default workspace root for Built-in Workspace MCP when idle (hot-editable in Web Console) |
| `GB_REMOTE_HOST` | `127.0.0.1` | Listen host for Built-in Workspace MCP server (`remote-mcp/server.mjs`) |
| `GB_REMOTE_PORT` | `8766` | Listen port for Built-in Workspace MCP server |
| `GB_REMOTE_TOKEN` | *(auto)* | Static Workspace MCP & Owner Token; auto-generated in `.gemini-bridge/remote-mcp.json` when unset |
| `GB_REMOTE_READONLY` | *(unset)* | Set to `1` to block `write_file`, `edit_file`, and `run_command` (hot-toggleable in Web Console) |
| `GB_OAUTH_REQUIRE_TOKEN` | *(unset)* | Set to `1` to enforce Workspace Owner Token on `/oauth/authorize` even on direct loopback |
| `GB_TUNNEL_TOKEN` | *(empty)* | Optional Cloudflare Named Tunnel token (Pro mode for permanent custom HTTPS domain) |
| `GB_TUNNEL_PUBLIC_URL` | *(empty)* | Optional permanent HTTPS base URL paired with `GB_TUNNEL_TOKEN` |
| `GB_CLOUDFLARED_BIN` | *(auto)* | Optional path to `cloudflared` binary (auto-detected or downloaded into `.gemini-bridge/bin/`) |
| `GB_REMOTE_NO_AUTH` | *(unset)* | Local debugging only: set to `1` to disable Workspace MCP token & OAuth checks |
| `GB_MAX_ATTACHMENTS` | `10` | Maximum files per request |
| `GB_MAX_FILE_MB` | `20` | Maximum size per attachment in MB |
| `GB_STATE_DIR` | `.gemini-bridge` | Directory for `state.json`, `remote-mcp.json`, `oauth.json`, `mcp-audit.jsonl`, and `results/*.json` |

---

## 7. Running Tests

All 6 automated test suites run on isolated ephemeral ports with temporary state directories (zero `npm install` needed, never interfering with a live relay):

```bash
npm test
# Or run individual suites:
node tests/protocol-test.mjs
node tests/worker-test.mjs
node tests/remote-mcp-test.mjs
node tests/v05-features-test.mjs
node tests/v051-ux-test.mjs
node tests/v051-roadmap-test.mjs
```

---

## License

[MIT](LICENSE)
