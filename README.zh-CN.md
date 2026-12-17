# Gemini Bridge — 把 Gemini / ChatGPT 网页端挂载为本地 Agent 的异步 Subagent / Worker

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

[English](README.md) | **简体中文**

**Gemini Bridge** 是一个零外部 npm 依赖、**100% 自闭环**的本地桥接与编排层：它把你浏览器中真实登录的 **Gemini** 与 **ChatGPT** 网页端封装为标准的 **Local Stdio MCP Server**、**HTTP/CLI 接口**与**本地 Web 管理控制台**，并内置**原生 Streamable HTTP Workspace MCP Server（支持 OAuth 2.0）**、**托管 Cloudflare 隧道**与**多模态本地文件上传**（图片、PDF、音视频、代码包等），让本地调度 Agent（Codex CLI、Claude Code、Antigravity、Cursor 等）可以将研究、审查、多模态分析或自主编码任务异步派发给网页端执行。

### v0.5.0 核心新特性

1. **内置零依赖 OAuth 2.0 授权服务（`remote-mcp/oauth.mjs`）**：
   - 完整实现 **RFC 9728**（`/.well-known/oauth-protected-resource`）、**RFC 8414**（`/.well-known/oauth-authorization-server`）、**RFC 7591** 动态客户端注册（`POST /oauth/register`）、暗色交互式授权确认页（`/oauth/authorize`）以及 **PKCE S256** 与 Refresh Token 签发（`POST /oauth/token`）。
   - 开箱即用，同时兼容要求 **OAuth 2.0**、**Bearer Token**（`POST /mcp`）或**密钥路径 URL**（`POST /s/<token>/mcp`）的各类网页端 MCP 连接器。
2. **实时 MCP 工具审计日志与 Diff 预览（`http://127.0.0.1:8765/`）**：
   - 每一次 Workspace MCP 工具调用（放行、拦截或失败）都会写入 `.gemini-bridge/mcp-audit.jsonl`，并在本地 Web 控制台实时展示（`GET /remote-mcp/audit`、`POST /remote-mcp/audit/clear`）。
   - 点击任意日志行即可展开完整参数、退出码、错误信息，以及针对 `edit_file` / `write_file` 的**彩色 Diff 变更预览**。
3. **一键只读 / 完全读写安全模式切换（`remoteMcpReadOnly` / `GB_REMOTE_READONLY=1`）**：
   - 在本地 Web 控制台一键热切换写文件与命令执行保护，无需重启服务。
   - 开启 **Read-Only** 后，`write_file`、`edit_file`、`run_command` 会被立即拦截并返回 `READ_ONLY_MODE`（同步记入审计日志），而 `read_file`、`list_dir`、`search_files`、`list_projects` 仍可正常用于安全只读审查。
4. **多项目工作区清单（`GET/POST /projects` + 第 7 个工具 `list_projects`）**：
   - 在 Web 控制台直接登记、查看（自动展示实时 **Git 分支徽章**）、一键激活（`POST /projects/:name/activate`）或移除（`DELETE /projects/:name`）多个本地代码仓库。
   - 新增第 7 个 Workspace MCP 工具 `list_projects`，并在其余 6 个编码工具上支持可选 `project` 参数按名切换项目；同时**运行中任务的 `git worktree` 沙箱锁定始终拥有最高优先级**。
5. **托管 Cloudflare 隧道（零账号 Quick Tunnel + 进阶固定域名 Named Tunnel）**：
   - 支持在 Web 控制台一键启停免账号的 **Quick Tunnel**（`trycloudflare.com`，自动检测系统 `cloudflared` 或自动下载至 `.gemini-bridge/bin/`），也支持配置 `GB_TUNNEL_TOKEN` 与 `GB_TUNNEL_PUBLIC_URL` 启用永久固定域名 **Pro Named Tunnel**。

配合浏览器扩展内置的**权限卡自动放行（`autoAllow`）**、**独立 Git Worktree 隔离**、**持久化 `workerId ↔ chatUrl` 会话追踪**与**双重完成判停（`result.json` + `<<TASK_DONE>>`）**，网页端模型即可独立完成改代码、跑测试并回传结构化结果，本地调度 Agent 只需审查 `git diff`、实时审计日志与 `resultJson`。

> **风控与合规提示**：网页端自动化属于非官方用法，请仅用于**个人低频辅助**，并**避免使用主力 Google / OpenAI 账号**。本项目在中继与扩展两层均内置了**严格单并发串行锁**、**默认 15～30 秒随机冷却间隔**（`GB_MIN_INTERVAL_MS=15000` + `GB_JITTER_MS=15000`）以及**默认每日 100 次调用上限**（`GB_DAILY_LIMIT=100`）。

---

## 1. 整体架构

```text
本地调度 Agent (Codex / Claude Code / Antigravity / Cursor)
  │  stdio MCP Tools:
  │    gemini_worker_submit / status / followup / list / cancel
  ▼
Local Stdio MCP Server (mcp/server.mjs，零依赖 Node ESM)
  │  HTTP 127.0.0.1:8765 (/tasks, /workers, /ask, /probe, /status, /config, /projects/*, /remote-mcp/*)
  ▼
本地中继 + 本地 Web 管理控制台 (relay/server.mjs + relay/task-store.mjs + relay/ui.html)
  ├── 本地 Web 管理界面：http://127.0.0.1:8765/（零外部依赖）
  │     ├── 实时状态、今日配额、热更新配置、一键 Read-Only / Full-Access 安全切换
  │     ├── 多项目工作区清单（实时 Git 分支徽章 + 一键 Activate）
  │     ├── 实时 Workspace MCP 工具审计日志与彩色 Diff 预览器
  │     └── 托管 Cloudflare 隧道（一键 Quick Tunnel / 永久域名 Pro Named Tunnel）
  ├── 持久化状态与热更新配置 (.gemini-bridge/state.json)
  ├── 严格单并发调度泵 (concurrency=1 + 15~30s 随机冷却 + 每日配额)
  ├── 自动拼装 Worker 契约 (可选自定义 promptPrefix 如 @workspace + resultFile + <<TASK_DONE>>)
  ├── 多模态本地附件校验与按需 base64 透传
  └── 一键启停内置 Workspace MCP 服务 (remote-mcp/server.mjs)
  │  WebSocket (ws://127.0.0.1:8765/ws)
  ▼
浏览器扩展 (extension/background.js + extension/content.js, MV3)
  ├── 复用现有 Gemini / ChatGPT 标签页，按 chatUrl 精准切回原对话继续返工
  ├── 通过 <input type="file"> DataTransfer 上传附件（含 paste/drop 兜底，无系统弹窗）
  ├── 常驻 autoAllow watcher：遇到 MCP 权限询问卡随机等待 1–2s 自动放行（“始终允许 / Always allow”，
  │   或双按钮权限卡如“拒绝 / 允许”中的通用“允许 / Allow”；仅限单次的“允许一次”不会被自动点）
  └── 双重完成判停：未见 <<TASK_DONE>> 时拉长工具间隙容忍窗口，防多轮 MCP 调用假完成
  │
  ▼
真实登录的 Gemini / ChatGPT 网页端
  │  Custom MCP Connector（通过托管 Cloudflare Quick/Named 隧道、Tailscale Funnel 或 ngrok HTTPS）
  ▼
内置 Streamable HTTP Workspace MCP (remote-mcp/server.mjs + oauth.mjs + tools.mjs, 127.0.0.1:8766)
  ├── 7 个工具：list_dir / search_files / read_file / write_file / edit_file / run_command / list_projects
  ├── 三重鉴权：OAuth 2.0 (RFC 9728/8414/7591 + PKCE S256)、Bearer Token (/mcp) 或密钥路径 (/s/<token>/mcp)
  ├── 安全隔离：动态 Worktree 沙箱锁定（最高优先级）+ 多项目 project 选择器 + Read-Only 只读保护
  └── 审计记录：实时记录所有工具调用与统一 Diff 预览至 .gemini-bridge/mcp-audit.jsonl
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
│   ├── server.mjs            # 本地中继（HTTP API + WebSocket + Web 控制台 + 隧道/MCP/项目/审计）
│   ├── task-store.mjs        # 持久化 Worker/Task/配置状态与 Prompt 契约包装
│   ├── ui.html               # 零依赖本地 Web 管理控制台（挂载在 /）
│   └── ws.mjs                # 零依赖 WebSocket 服务端
├── remote-mcp/
│   ├── server.mjs            # 零依赖 Streamable HTTP Workspace MCP 服务端（默认端口 8766）
│   ├── oauth.mjs             # 零依赖 OAuth 2.0 授权服务（RFC 9728/8414/7591 + PKCE S256）
│   └── tools.mjs             # 7 个沙箱化工作区工具、Worktree 锁定、只读模式与 Diff 审计
├── mcp/
│   └── server.mjs            # 零依赖 stdio MCP Server（暴露 5 个 Worker 工具）
├── agent/
│   └── ask.mjs               # CLI 客户端（支持异步派单/查询/追问与同步提问）
├── scripts/
│   └── setup.mjs             # 跨平台一键部署脚本（中继 + Web 控制台 + MCP + Skill）
├── tests/
│   ├── protocol-test.mjs     # 中继协议与限频回归测试
│   ├── worker-test.mjs       # 异步 Worker + 会话复用 + 附件 + MCP stdio 集成测试
│   ├── remote-mcp-test.mjs   # 内置 Workspace MCP、Web UI、热配置与 Worktree 沙箱测试
│   ├── v05-features-test.mjs # v0.5.0 OAuth 2.0 PKCE、只读模式、多项目清单与审计 Diff 测试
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

Agent 会自动执行零依赖引导脚本 [scripts/setup.mjs](scripts/setup.mjs)（检查 Node、后台启动中继与本地 Web 管理控制台、合并写入 MCP 配置、安装全局 Skill），最后只提示你把 `extension/` 目录加载到浏览器一次即可。

也可以自己一行运行引导脚本：
```bash
node scripts/setup.mjs --workspace /path/to/your/repo --prefix @workspace
```

---

### 手动 3 步部署

#### 第一步：启动本地中继并打开 Web 管理控制台

```bash
node relay/server.mjs
# Windows 也可直接运行: start-relay.cmd
```

在浏览器访问 **`http://127.0.0.1:8765/`** 即可直接管理所有参数、登记多个工作区项目、查看配额/任务队列与实时 MCP 审计日志，并一键启停内置 Workspace MCP 与 Cloudflare 隧道。

也可以在启动前通过环境变量传入默认工作区或自定义连接器前缀（后续均可在 Web 控制台热修改）：

```bash
# PowerShell
$env:GB_WORKSPACE_DIR="C:\path\to\repo"
$env:GB_PROMPT_PREFIX="@workspace"
node relay/server.mjs

# bash / zsh
GB_WORKSPACE_DIR="/path/to/repo" GB_PROMPT_PREFIX="@workspace" node relay/server.mjs
```

#### 第二步：加载浏览器扩展

1. 打开 `chrome://extensions` 或 `edge://extensions`；
2. 开启 **开发者模式（Developer mode）**；
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本仓库的 `extension/` 目录；
4. 在浏览器中打开并登录 `https://gemini.google.com`（和/或 `https://chatgpt.com`）。

#### 第三步：验收连接

在本地 Web 管理控制台（`http://127.0.0.1:8765/`）点击 **Probe Gemini** / **Probe ChatGPT**，或运行命令行：

```bash
node agent/ask.mjs --status
node agent/ask.mjs --probe
# ChatGPT 可选：
node agent/ask.mjs --probe --provider chatgpt
```

看到 `扩展连接: 是` 且 `--probe` 返回的 `editor` 非空即表示就绪（输入框为空时 Gemini 会暂时隐藏发送按钮，`sendButtons: []` 属正常现象）。

---

## 4. 内置 Workspace MCP 与本地 Web 控制台（全自闭环自主编码）

无需安装任何第三方网页 MCP 插件。Gemini Bridge 内置了完整的 **Streamable HTTP Workspace MCP Server**（`remote-mcp/server.mjs`），原生集成了 **OAuth 2.0 授权**、**托管 Cloudflare 隧道**、**一键只读保护**、**多项目清单**与**实时审计 Diff 面板**：

### 配置步骤

1. **打开本地 Web 管理控制台** `http://127.0.0.1:8765/`，设置默认 **Workspace Root**（或在 **Project Inventory** 面板添加多个项目并一键 **Activate**）。
2. **一键启动 Workspace MCP**（也可独立执行 `node remote-mcp/server.mjs`）：
   - 默认监听 `http://127.0.0.1:8766`；
   - 自动生成静态令牌并持久化至 `.gemini-bridge/remote-mcp.json`，OAuth 2.0 动态客户端与令牌持久化至 `.gemini-bridge/oauth.json`。
3. **通过托管 Cloudflare 隧道暴露 HTTPS**：
   - **Quick Tunnel（免账号一键启动）**：在 Web 控制台点击 **Start Tunnel** 即可生成临时公网地址 `https://<random>.trycloudflare.com`（自动检测 `PATH` 中的 `cloudflared` 或自动下载到 `.gemini-bridge/bin/`）。
   - **Pro Named Tunnel（永久自定义域名）**：通过环境变量或 Web 控制台填入 `GB_TUNNEL_TOKEN` 与 `GB_TUNNEL_PUBLIC_URL`（如 `https://mcp.yourdomain.com`），免去重启换域名烦恼。
   - *（同样支持手动运行 `cloudflared tunnel --url http://127.0.0.1:8766`，或使用 **Tailscale Funnel**、**ngrok** 与自有反向代理。）*
4. **在 Gemini / ChatGPT 网页端添加 Custom MCP Connector**（按连接器能力任选其一）：
   - **OAuth 2.0（PKCE S256 + 动态注册）**：直接填入 `https://<你的隧道域名>/mcp`。未鉴权请求会返回 `401` 并携带 `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`，自动引导完成 `/.well-known/oauth-authorization-server` → `POST /oauth/register` → `/oauth/authorize` 授权确认 → `POST /oauth/token`。
   - **密钥路径地址**（无需额外请求头与 OAuth 时最省事）：`https://<你的隧道域名>/s/<token>/mcp`
   - **标准 Bearer 地址**：`https://<你的隧道域名>/mcp`（附带请求头 `Authorization: Bearer <token>`）
5. **配置自定义触发前缀（可选）**：
   - 若你在网页端通过 `@` 前缀呼出自定义连接器（例如 `@workspace` 或你自定义的名称），直接在 Web 控制台设置 **Default Prompt Prefix**，或通过 `GB_PROMPT_PREFIX` / `--prefix` / 单任务 `promptPrefix` 灵活指定。

### 内置 7 个工作区工具

| 工具名 | 说明 |
| :--- | :--- |
| `list_dir` | 列出指定深度的目录与文件（自动跳过 `.git` 和 `node_modules`，支持可选 `project`） |
| `search_files` | 在工作区 UTF-8 文本文件中执行正则或子串搜索（支持可选 `project`） |
| `read_file` | 按行号范围读取文件内容（1-based 闭区间，带体积上限保护，支持可选 `project`） |
| `write_file` | 在工作区内新建或覆写 UTF-8 文件（自动创建父目录，支持可选 `project`；只读模式下禁用） |
| `edit_file` | 对工作区文件执行精确字符串替换（支持可选 `project`；只读模式下禁用） |
| `run_command` | 严格在工作区目录内执行终端命令（内置超时与输出截断保护，支持可选 `project`；只读模式下禁用） |
| `list_projects` | 返回已登记的多项目清单（含路径存在性、实时 Git 分支）、当前锁定 Worktree、默认工作区与只读状态 |

### 安全防护：动态 Worktree 锁定、只读模式、多项目与审计 Diff

- **动态 Git Worktree 沙箱锁定（最高优先级）**：每次工具被调用前，`remote-mcp/server.mjs` 都会实时读取 `.gemini-bridge/state.json`。当存在状态为 **`running`** 且绑定了 **`worktree`** 的任务时，**所有工具都会强制锁定在该独立 `git worktree` 内**（即使传入了 `project` 参数也不例外；越界或符号链接逃逸均返回 `PATH_OUTSIDE_WORKSPACE`）。
- **多项目工作区清单**：通过 Web 控制台或中继接口（`GET /projects`、`POST /projects`、`POST /projects/:name/activate`、`DELETE /projects/:name`）管理多个本地仓库。无运行中 worktree 任务时，网页模型可通过 `list_projects` 查看清单并在工具参数中指定 `{ "project": "<项目名>" }` 跨项目只读/编辑，无需切换全局默认工作区。
- **一键只读 / 完全读写安全模式**：在 Web 控制台实时切换 `remoteMcpReadOnly`（或启动时传入 `GB_REMOTE_READONLY=1`）。开启只读后，`write_file`、`edit_file`、`run_command` 会被立即拦截并返回 `READ_ONLY_MODE`，而读/搜/列目录工具保持可用，适合纯代码审查与架构调研。
- **实时工具审计日志与 Diff 预览**：所有工具调用（含被只读模式拦截的调用）都会记录到 `.gemini-bridge/mcp-audit.jsonl`（保留最近 200 条），并在 Web 控制台实时刷新展示（`GET /remote-mcp/audit`、`POST /remote-mcp/audit/clear`），点击即可查看参数、退出码与 `edit_file` / `write_file` 的彩色统一 Diff。

---

## 5. 接入本地 Agent（MCP & Skill）

### 方式 A：作为 Local Stdio MCP Server 注册（推荐）

在你的本地 Agent（Antigravity / Claude Code / Codex / Cursor）MCP 配置中添加：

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

*（也可以不在 MCP 环境变量中写死 `GB_PROMPT_PREFIX`，直接在本地 Web 控制台 `http://127.0.0.1:8765/` 中按需热切换默认前缀。）*

暴露的 5 个 MCP 工具：
* `gemini_worker_submit`：提交异步任务（支持 `provider: "gemini" | "chatgpt"`、`attachments: ["本地文件路径"]` 多模态上传、`createWorktree: true` 自动 `git worktree add` 隔离、自定义 `promptPrefix`、`doneMarker`、`timeoutMs`），立即返回 `taskId / workerId / resultFile`。
* `gemini_worker_status`：查询任务状态（`queued / running / done / failed / blocked / cancelled`）、`provider`、`geminiUrl`、`resultJson`、`uploadedAttachments`、`doneMarkerSeen`、`autoAllowed` 与完整文本。
* `gemini_worker_followup`：对已有 `workerId` 追问返工（同样支持附带 `attachments` 和 `promptPrefix`），自动复用其绑定的 `provider`、`geminiUrl`、`worktree` 与 `branch`。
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

# 异步编码派单（独立 worktree + 自定义连接器前缀）
node agent/ask.mjs --submit --prefix @workspace --worktree /path/to/worktree "分析 auth 模块并补充单元测试"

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

## 6. 常用环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GB_PORT` | `8765` | 本地中继与 Web 控制台监听端口（仅绑定 `127.0.0.1`） |
| `GB_TOKEN` | *(空)* | 可选访问令牌；设置后 HTTP 与 WebSocket 均需携带校验（可在 Web 控制台填入） |
| `GB_MIN_INTERVAL_MS` | `15000` | 两次提问的最小冷却间隔（毫秒，支持 Web 控制台热修改） |
| `GB_JITTER_MS` | `15000` | 附加随机抖动上限（毫秒，默认总冷却 15～30 秒，支持 Web 控制台热修改） |
| `GB_DAILY_LIMIT` | `100` | 每日调用上限（设为 `0` 关闭限制，支持 Web 控制台热修改） |
| `GB_PROMPT_PREFIX` | *(空)* | 异步任务自动添加的首行前缀（例如 `@workspace` 或自定义连接器名称，支持 Web 控制台热修改） |
| `GB_WORKSPACE_DIR` | *(当前目录)* | 无运行中 worktree 任务时，内置 Workspace MCP 的默认工作区根目录（支持 Web 控制台热修改） |
| `GB_REMOTE_HOST` | `127.0.0.1` | 内置 Workspace MCP 服务端（`remote-mcp/server.mjs`）监听地址 |
| `GB_REMOTE_PORT` | `8766` | 内置 Workspace MCP 服务端监听端口 |
| `GB_REMOTE_TOKEN` | *(自动生成)* | 可选固定鉴权令牌；未设置时自动生成并持久化到 `.gemini-bridge/remote-mcp.json` |
| `GB_REMOTE_READONLY` | *(未启用)* | 设为 `1` 时以只读安全模式启动 Workspace MCP（禁止写文件与执行命令；支持在 Web 控制台一键热切换） |
| `GB_TUNNEL_TOKEN` | *(空)* | 可选 Cloudflare 固定隧道 Token（进阶固定域名模式；支持在 Web 控制台写入，不回显明文） |
| `GB_TUNNEL_PUBLIC_URL` | *(空)* | 可选自定义永久 HTTPS 域名（如 `https://mcp.yourdomain.com`），配合 `GB_TUNNEL_TOKEN` 使用 |
| `GB_CLOUDFLARED_BIN` | *(自动)* | 可选 `cloudflared` 二进制路径（默认优先检测系统 `PATH`，缺失时自动下载至 `.gemini-bridge/bin/`） |
| `GB_REMOTE_NO_AUTH` | *(未启用)* | 仅限本地调试：设为 `1` 时关闭 Workspace MCP 令牌与 OAuth 校验 |
| `GB_MAX_ATTACHMENTS` | `10` | 单次请求最大附件数量 |
| `GB_MAX_FILE_MB` | `20` | 单附件最大体积（MB） |
| `GB_STATE_DIR` | `.gemini-bridge` | `state.json`、`remote-mcp.json`、`oauth.json`、`mcp-audit.jsonl` 与 `results/*.json` 持久化目录 |

---

## 7. 运行自动化测试

测试使用隔离端口与临时状态目录，不会干扰 `8765` 上运行的中继或 `8766` 上的 Workspace MCP：

```bash
node tests/protocol-test.mjs
node tests/worker-test.mjs
node tests/remote-mcp-test.mjs
node tests/v05-features-test.mjs
```

---

## 开源协议

[MIT](LICENSE)
