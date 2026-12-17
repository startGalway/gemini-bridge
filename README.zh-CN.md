# Gemini Bridge — 把 Gemini / ChatGPT 网页端挂载为本地 Agent 的异步 Subagent / Worker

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

[English](README.md) | **简体中文**

**Gemini Bridge** 是一个零外部 npm 依赖的本地桥接与编排层：它把你浏览器中真实登录的 **Gemini** 与 **ChatGPT** 网页端封装为标准的 **Local MCP Server** 和 **HTTP/CLI 接口**，支持**多模态本地文件上传**（图片、PDF、音视频、代码包等），让本地调度 Agent（Codex CLI、Claude Code、Antigravity、Cursor 等）可以将研究、审查、多模态分析或自主编码任务异步派发给网页端执行。

当网页端挂载了原生工具连接器（如 `@webcodex` 或任意远程 MCP Connector）时，配合本扩展内置的**权限卡自动放行（`autoAllow`）**、**独立 Git Worktree 隔离**与**双重完成判停（`result.json` + `<<TASK_DONE>>`）**，网页端模型可以作为异步编码 Worker 独立完成改代码、跑测试并回传结构化结果。

> **风控与合规提示**：网页端自动化属于非官方用法，请仅用于**个人低频辅助**，并**避免使用主力 Google / OpenAI 账号**。本项目在中继与扩展两层均内置了**严格单并发串行锁**、**默认 15～30 秒随机冷却间隔**（`GB_MIN_INTERVAL_MS=15000` + `GB_JITTER_MS=15000`）以及**默认每日 100 次调用上限**（`GB_DAILY_LIMIT=100`）。

---

## 1. 整体架构

```text
本地调度 Agent (Codex / Claude Code / Antigravity / Cursor)
  │  stdio MCP Tools:
  │    gemini_worker_submit / status / followup / list / cancel
  ▼
Local MCP Server (mcp/server.mjs，零依赖 Node ESM)
  │  HTTP 127.0.0.1:8765 (/tasks, /workers, /ask, /probe, /status)
  ▼
本地中继 Relay (relay/server.mjs + relay/task-store.mjs)
  ├── 持久化状态 (.gemini-bridge/state.json): workerId ↔ provider ↔ chatUrl ↔ worktree/branch
  ├── 严格单并发调度泵 (concurrency=1 + 15~30s 随机冷却 + 每日配额)
  ├── 自动拼装 Worker 契约 (可选 GB_PROMPT_PREFIX=@webcodex + resultFile + <<TASK_DONE>>)
  ├── 多模态本地附件校验与按需 base64 透传
  └── 仅绑定回环地址 127.0.0.1，不接触 Cookie，不做外部网络请求
  │  WebSocket (ws://127.0.0.1:8765/ws)
  ▼
浏览器扩展 (extension/background.js + extension/content.js, MV3)
  ├── 复用现有 Gemini / ChatGPT 标签页，按 chatUrl 精准切回原对话继续返工
  ├── 通过 <input type="file"> DataTransfer 上传附件（含 paste/drop 兜底，无系统弹窗）
  ├── 常驻 autoAllow watcher：遇到权限询问卡随机等待 1–2s 自动放行——“始终允许”（always），或两按钮权限卡（如 Webcodex 的“search webcodex resources / work on project”，按钮“拒绝 / 允许”）里的通用“允许”（allow）；仅限单次的“允许一次”不会被自动点
  └── 双重完成判停：未见 <<TASK_DONE>> 时拉长工具间隙容忍窗口，防多轮 MCP 调用假完成
  │
  ▼
真实登录的 Gemini / ChatGPT 网页端 ──(原生 Tool Calling，如 @webcodex)──▶ 独立 Git Worktree
```

---

## 2. 目录结构

```text
gemini-bridge/
├── extension/                # Chrome / Edge 通用 Manifest V3 扩展
│   ├── manifest.json         # 支持 gemini.google.com / chatgpt.com / chat.openai.com
│   ├── background.js         # 全局串行锁、限频/配额持久化、chatUrl 会话路由
│   ├── content.js            # Gemini & ChatGPT 适配器、附件上传、autoAllow、双重判停
│   └── popup.html / popup.js # 状态面板（中继连接、今日配额与冷却区间）
├── relay/
│   ├── server.mjs            # 本地中继（HTTP API + WebSocket + 异步任务调度泵）
│   ├── task-store.mjs        # 持久化 Worker/Task 状态与 Prompt 契约包装
│   └── ws.mjs                # 零依赖 WebSocket 服务端
├── mcp/
│   └── server.mjs            # 零依赖 stdio MCP Server（暴露 5 个 Worker 工具）
├── agent/
│   └── ask.mjs               # CLI 客户端（支持异步派单/查询/追问与同步提问）
├── scripts/
│   └── setup.mjs             # 跨平台一键部署脚本（中继 + MCP + Skill）
├── tests/
│   ├── protocol-test.mjs     # 中继协议与限频回归测试
│   ├── worker-test.mjs       # 异步 Worker + 会话复用 + 附件 + MCP stdio 集成测试
│   └── e2e-chrome.mjs        # 真实 Chrome + 本地夹具页 E2E 测试
├── SKILL.md                  # Agent Skill 规范（一句话自动部署 + 派单验收流程）
├── start-relay.cmd           # Windows 快速启动中继
├── gemini-ask.cmd            # Windows CLI 快捷脚本
├── LICENSE                   # MIT 协议
└── .gitignore
```

**环境要求**：Node.js ≥ 18（推荐 ≥ 22，使用内置 `fetch` 与 `WebSocket`，**零第三方 npm 依赖**），Chrome 或 Edge 浏览器。

---

## 3. 快速开始

### 方式 0：交给 Agent 一句话自动部署（最省事）

把仓库 clone 下来后，直接对你的本地 Agent（Antigravity / Claude Code / Codex / Cursor）说一句：

> **“按 `gemini-bridge/SKILL.md` 帮我部署并启用 gemini-bridge”**

Agent 会自动执行零依赖引导脚本 [scripts/setup.mjs](scripts/setup.mjs)（检查 Node、后台启动中继、合并写入 MCP 配置、安装全局 Skill），最后只提示你把 `extension/` 目录加载到浏览器一次即可。

也可以自己一行运行引导脚本：
```bash
node scripts/setup.mjs --prefix @webcodex
```

---

### 手动 3 步部署

#### 第一步：启动本地中继

```bash
node relay/server.mjs
# Windows 也可直接运行: start-relay.cmd
```

如需默认自动在所有 Worker 任务开头加上 `@webcodex`（或其它网页端扩展前缀），启动前设置环境变量：

```bash
# PowerShell
$env:GB_PROMPT_PREFIX="@webcodex"
node relay/server.mjs

# bash / zsh
GB_PROMPT_PREFIX="@webcodex" node relay/server.mjs
```

#### 第二步：加载浏览器扩展

1. 打开 `chrome://extensions` 或 `edge://extensions`；
2. 开启 **开发者模式（Developer mode）**；
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本仓库的 `extension/` 目录；
4. 在浏览器中打开并登录 `https://gemini.google.com`（和/或 `https://chatgpt.com`）。

#### 第三步：验收连接

```bash
node agent/ask.mjs --status
node agent/ask.mjs --probe
# ChatGPT 可选：
node agent/ask.mjs --probe --provider chatgpt
```

看到 `扩展连接: 是` 且 `--probe` 返回的 `editor` 非空即表示就绪（输入框为空时 Gemini 会暂时隐藏发送按钮，`sendButtons: []` 属正常现象）。

---

## 4. 接入本地 Agent（MCP & Skill）

### 方式 A：作为 Local MCP Server 注册（推荐）

在你的本地 Agent（Antigravity / Claude Code / Codex / Cursor）MCP 配置中添加：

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

暴露的 5 个 MCP 工具：
* `gemini_worker_submit`：提交异步任务（支持 `provider: "gemini" | "chatgpt"`、`attachments: ["本地文件路径"]` 多模态上传、`createWorktree: true` 自动 `git worktree add` 隔离、自定义 `promptPrefix`、`doneMarker`、`timeoutMs`），立即返回 `taskId / workerId / resultFile`。
* `gemini_worker_status`：查询任务状态（`queued / running / done / failed / blocked / cancelled`）、`provider`、`geminiUrl`、`resultJson`、`uploadedAttachments`、`doneMarkerSeen`、`autoAllowed` 与完整文本。
* `gemini_worker_followup`：对已有 `workerId` 追问返工（同样支持附带 `attachments`），自动复用其绑定的 `provider`、`geminiUrl`、`worktree` 与 `branch`。
* `gemini_worker_list`：列出已知 Worker 与最近任务。
* `gemini_worker_cancel`：取消仍在排队中的任务。

### 方式 B：安装为 Agent Skill + 常驻调度优先规则

1. 将仓库中的 [SKILL.md](SKILL.md) 放入你的全局或项目 `.agents/skills/gemini-bridge/SKILL.md`，Agent 即可按手册自动完成状态自检、派单、轮询与 `git diff` 验收。
2. **强制“本地 Agent 只调度，执行优先走 `gemini-bridge`”（推荐）**：由于 Skill 为按需触发，建议把下面这段简短规则贴进你的全局或项目 `AGENTS.md` / `GEMINI.md` / `CLAUDE.md` 中，让本地 Agent 默认优先派单执行：

```markdown
## Subagent 调度规则（gemini-bridge）
- 本地 Agent 默认作为调度器：只负责需求拆解、派单、轮询状态、审查 `git diff` / `resultJson` 与最终合入。
- 遇到执行层面任务（多文件编码、重构、补测试、深度调研、图片/PDF/音视频多模态分析），优先调用 `gemini-bridge-worker`（改代码时开启 `createWorktree: true`）委派给网页端 Subagent 执行，而不是全部在本地直接执行。
- 验收不通过或需要返工时，优先用 `gemini_worker_followup` 复用同一个 `workerId` 会话继续修改。
- 仅在简单单行改动、中继/扩展离线、触达每日上限（`DAILY_LIMIT_EXCEEDED`）或用户明确要求本地直出时，才由本地 Agent 亲自兜底执行。
```

### 方式 C：CLI 命令行调用

```bash
# 异步派单（支持 --provider gemini|chatgpt 与可重复 --file 上传本地多模态附件）
node agent/ask.mjs --submit --provider chatgpt --file ./screenshot.png --file ./spec.pdf "结合截图和文档给出修改建议"

# 异步编码派单（独立 worktree）
node agent/ask.mjs --submit --worktree /path/to/worktree "分析 auth 模块并补充单元测试"

# 查询任务状态与 resultJson
node agent/ask.mjs --task <taskId> --json

# 在同一个对话中追问返工
node agent/ask.mjs --followup <workerId> "请把刚才失败的边界用例一并修掉"

# 查看所有 Worker
node agent/ask.mjs --workers

# 同步轻量问答（默认复用当前对话）
node agent/ask.mjs "用三句话总结 Raft 的选主流程"
```

---

## 5. 常用环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GB_PORT` | `8765` | 本地中继监听端口（仅绑定 `127.0.0.1`） |
| `GB_TOKEN` | *(空)* | 可选访问令牌；设置后 HTTP 与 WebSocket 均需携带校验 |
| `GB_MIN_INTERVAL_MS` | `15000` | 两次提问的最小冷却间隔（毫秒） |
| `GB_JITTER_MS` | `15000` | 附加随机抖动上限（毫秒，默认总冷却 15～30 秒） |
| `GB_DAILY_LIMIT` | `100` | 每日调用上限（设为 `0` 关闭限制） |
| `GB_PROMPT_PREFIX` | *(空)* | 异步任务自动添加的首行前缀（例如 `@webcodex`） |
| `GB_MAX_ATTACHMENTS` | `10` | 单次请求最大附件数量 |
| `GB_MAX_FILE_MB` | `20` | 单附件最大体积（MB） |
| `GB_STATE_DIR` | `.gemini-bridge` | Worker/Task 状态与 `results/*.json` 持久化目录 |

---

## 6. 运行自动化测试

测试使用隔离端口（`18765` / `18766`）和临时状态目录，不会干扰 `8765` 上运行的中继：

```bash
node tests/protocol-test.mjs
node tests/worker-test.mjs
```

---

## 开源协议

[MIT](LICENSE)
