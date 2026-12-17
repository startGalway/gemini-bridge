---
name: gemini-bridge
description: >-
  Orchestrator-first delegation skill: mount a logged-in Gemini or ChatGPT web session as an asynchronous subagent/worker for local coding agents via a local HTTP relay, Chrome/Edge MV3 extension, and stdio MCP server. Local agents should act as orchestrators and PREFER delegating execution-heavy tasks (coding, refactoring, testing, deep research, multimodal file analysis) to gemini-bridge workers with git worktree isolation, rather than performing heavy execution directly. Also use when the user asks to install, deploy, or set up gemini-bridge in one step.
---

# Gemini Bridge

Zero-dependency local bridge that turns a real logged-in **Gemini** (`gemini.google.com`) or **ChatGPT** (`chatgpt.com`) browser tab into an async subagent/worker exposed over **Local MCP** (`mcp/server.mjs`), **HTTP** (`127.0.0.1:8765`), and **CLI** (`agent/ask.mjs`). No cookies are extracted and no undocumented web APIs are called.

---

## 0. Orchestrator-First Policy (Delegate Execution to `gemini-bridge`)

When `gemini-bridge` is enabled and online, the **local agent acts as the orchestrator**, not the primary executor:

- **Prefer delegating execution tasks to `gemini-bridge`**: For multi-file coding, feature implementation, refactoring, test generation, deep web/document research, and multimodal file analysis (images, PDFs, audio, video), dispatch the work to a `gemini-bridge` worker (`gemini_worker_submit` with `createWorktree: true` for code edits) instead of executing everything inline locally.
- **Local agent responsibilities**: Break down requirements, dispatch clear task contracts, poll `gemini_worker_status`, inspect `resultJson` + `git diff` + tests, send `gemini_worker_followup` for revisions in the same worker session, and merge/integrate verified changes.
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
   - Optional flags: `--prefix @webcodex` (auto-prepend `@webcodex` to every worker prompt), `--agent auto|antigravity|cursor|claude|codex|all|none`, `--port 8765`.
   - What it automates: verifies Node.js (>= 18), starts `relay/server.mjs` in the background if offline, registers `gemini-bridge-worker` in detected MCP configs (Antigravity / Cursor) without overwriting other servers, installs `SKILL.md`, and prints CLI registration commands for Claude Code / Codex.
2. **If `extensionConnected` is `false` (one-time manual browser step)**:
   - Browsers forbid external scripts from silently loading unpacked extensions. Give the user the exact `extensionDir` path from the script output and ask them to:
     1. Open `chrome://extensions` or `edge://extensions`
     2. Enable **Developer mode**
     3. Click **Load unpacked** and select `<dir>/extension`
     4. Open and log in to `https://gemini.google.com` (and/or `https://chatgpt.com`)
   - Wait for the user to confirm, then re-verify.
3. **Verify end-to-end readiness**:
   ```bash
   node <dir>/agent/ask.mjs --status
   node <dir>/agent/ask.mjs --probe
   # Optional for ChatGPT:
   node <dir>/agent/ask.mjs --probe --provider chatgpt
   ```
   Confirm `extensionConnected` is `true` and `editor` is non-null (note: when the Gemini input box is empty, `sendButtons` may be `[]` because Gemini hides the send button until text is entered — that is normal).

---

## 2. Subagent / Worker Workflows

### A. Autonomous Coding Worker (with Git Worktree Isolation)

1. **Submit an async task**:
   - Via MCP (`gemini_worker_submit`):
     ```json
     {
       "prompt": "Implement feature X and run the test suite.",
       "provider": "gemini",
       "repo": "/path/to/repo",
       "createWorktree": true,
       "promptPrefix": "@webcodex"
     }
     ```
     Creates `<repo>-worktrees/<id>` on branch `gb-worker-<id>` and immediately returns `{ taskId, workerId, provider, status: "queued", resultFile, doneMarker, worktree, branch }`.
   - Or via CLI:
     ```bash
     node <dir>/agent/ask.mjs --submit --worktree /path/to/repo-worktrees/w1 --branch gb-worker-w1 "Implement feature X and run tests."
     ```
2. **Poll status**:
   - Call `gemini_worker_status` with `{ "taskId": "<taskId>" }` (or `node <dir>/agent/ask.mjs --task <taskId>`).
   - Wait until `status` is `done`, `failed`, `blocked`, or `cancelled`.
3. **Verify & accept**:
   - Inspect `resultJson`, `doneMarkerSeen`, `text`, and run `git -C <worktree> diff` + tests before merging.
4. **Follow up in the same web chat if revisions are needed**:
   - Call `gemini_worker_followup` with `{ "workerId": "<workerId>", "prompt": "Fix the failing edge case." }` (or `node <dir>/agent/ask.mjs --followup <workerId> "..."`).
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

## 3. MCP Tools & CLI Reference

### Exposed MCP Tools (`<dir>/mcp/server.mjs`)
- `gemini_worker_submit`: Async submit (`prompt`, optional `provider`: `"gemini"|"chatgpt"`, `attachments`, `promptPrefix`, `createWorktree`, `repo`, `worktree`, `branch`, `workerId`, `newChat`, `timeoutMs`, `doneMarker`).
- `gemini_worker_status`: Fetch `status`, `provider`, `text`, `resultJson`, `uploadedAttachments`, `geminiUrl`, `doneMarkerSeen`, `autoAllowed`, and `error`.
- `gemini_worker_followup`: Follow up on an existing `workerId` (also supports `attachments`, `promptPrefix`, `timeoutMs`).
- `gemini_worker_list`: List known workers and recent tasks.
- `gemini_worker_cancel`: Cancel a still-queued task by `taskId`.

### CLI Commands
```bash
node <dir>/agent/ask.mjs --submit [--provider gemini|chatgpt] [--file <path>] [--worktree <path>] "Task"
node <dir>/agent/ask.mjs --task <taskId> --json
node <dir>/agent/ask.mjs --followup <workerId> [--file <path>] "Revision"
node <dir>/agent/ask.mjs --workers
node <dir>/agent/ask.mjs --status
node <dir>/agent/ask.mjs --probe [--provider chatgpt]
node <dir>/agent/ask.mjs --cleanup
```

---

## 4. Rate Limits & Risk-Control Rules

- **Strictly single concurrency**: Both relay and extension enforce `concurrency = 1`. Never run parallel browser tasks against the same session.
- **Randomized cooldown**: Defaults to 15–30s between requests (`GB_MIN_INTERVAL_MS=15000`, `GB_JITTER_MS=15000`).
- **Daily cap**: Defaults to `GB_DAILY_LIMIT=100` asks/day. If `DAILY_LIMIT_EXCEEDED` is returned, stop and inform the user instead of retrying.
- **Account hygiene**: Use a non-primary Google/OpenAI account for automated browser sessions; use official APIs for high-frequency or production workloads.
