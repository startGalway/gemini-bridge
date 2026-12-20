# Gemini Bridge (v0.5.2) — 把 Gemini / ChatGPT / Claude / DeepSeek / Kimi / Grok 网页端挂载为异步 Subagent 与本地 `/v1` AI 网关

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

[English](README.md) | **简体中文**

**Gemini Bridge（`v0.5.2`）** 是一个零外部 npm 依赖、**100% 自闭环**的本地桥接与编排层：它把你浏览器中真实登录的 **Gemini**、**ChatGPT**、**Claude**、**DeepSeek**、**Kimi** 与 **Grok** 网页会话封装为标准的 **Local Stdio MCP Server**、**OpenAI / Anthropic 兼容 `/v1` 本地网关**、**HTTP/CLI 接口**与**中英双语（`EN` / `中文`）本地 Web 管理控制台**，内置**专属托管 Worker 浏览器（`~/.gemini-bridge/browser-profile`，7×24 守护保活，零 CDP 标记）**与**多标签页真并发连接池（默认 `maxConcurrency = 3`，绝不劫持人类前台标签页，自动继承 Google `/u/<N>/` 多账号路径）**，并支持**可插拔网页→本地 MCP 双模式架构**（既可一键复用 **`@webcodex`** 等第三方外部连接器，也可使用**内置原生 Streamable HTTP Workspace MCP Server + OAuth 2.0 PKCE**）、**中继原生 Git Worktree 生命周期管理器**、**托管 Cloudflare 隧道**与**多模态本地文件上传**（图片、PDF、音视频、代码包等），全程**不提取任何 Cookie、不调用非公开网页私有 API**。

### v0.5.2 核心新特性

1. **任务级 `readOnly: true` 端到端安全约束**：
   - 在 `gemini_worker_submit`、`gemini_worker_followup`、`gemini_worker_status`、中继接口（`/ask`、`/tasks`、`/workers/:id/followup`）及 WebSocket 任务下发中新增布尔字段 `readOnly`（追问自动继承 `worker.readOnly`，可显式覆盖）。
   - 同时传入 `readOnly: true` 与 `createWorktree: true` 会直接拒绝并返回 `READ_ONLY_CONFLICT`（中继 HTTP 400 / MCP 错误响应）；开启后统一生成严格只读版 `[Worker Execution Contract]`。
   - **内置 Workspace MCP 硬阻断**：`remote-mcp/tools.mjs` 新增并发作用域感知锁，即使全局 `remoteMcpReadOnly` 为 `false`，只要对应工作区/目录存在运行中的 `readOnly: true` 任务，也会以 `READ_ONLY_MODE` 阻断 `write_file`、`edit_file` 与 `run_command`。
   - **扩展 `autoAllow` 故障封闭（Fail-Closed）**：面向 `@webcodex` 等外部连接器时，`extension/content.js` 在 `readOnly: true` 下拒绝写入/修改/执行/模糊权限弹窗与 `deep_research_plan` 计划卡，仅放行明确只读工具，优先选择最小权限 `once` 而非 `always`，并将同组所有非 `deny` 兄弟按钮标记进 `autoAllowState.tried`，杜绝 `readOnlyCount` 归零后被常驻 watcher 误点 `Always allow`。
2. **Gemini DOM 代码块围栏提取与裸 `JSON{...}` 回退解析**：
   - 修复 `extension/content.js` 对 Gemini `<code-block>` / `.code-block` 及无标签代码头的转换逻辑，正确输出带缩进的 ```` ```lang ```` Markdown 围栏，避免代码头语言文本拼接成 `JSON{...}`。
   - 在 `relay/task-store.mjs` 中保留 fenced ```` ```json ```` 优先解析的同时，新增括号配平回退解析器，安全提取 `doneMarker` 前或回复末尾的裸 `JSON{...}` / `json\n{...}` 对象。
3. **中继端口自动发现、Linux `systemd --user` GUI 环境继承与安装引导优化**：
   - `agent/ask.mjs` 与 `mcp/server.mjs` 在未显式设置 `--relay`、`GB_RELAY`、`GB_PORT` 时自动从 `extension/relay-defaults.json` 发现中继地址（显式参数与环境变量仍优先）。
   - `scripts/daemon.mjs` 生成不带引号的 `WorkingDirectory=`（支持空格与 `%` 转义）及 `PassEnvironment=DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR WAYLAND_DISPLAY`，确保用户级服务干净继承 GUI 环境变量。
   - `scripts/setup.mjs` 在检测到可达外部 MCP（如 `@webcodex`）时输出 `externalMcpRecommendation`，并在 Linux 缺失 `DISPLAY`/`WAYLAND_DISPLAY`/`XAUTHORITY` 启动浏览器时输出 `linuxDisplayHint`。
   - 校准 `SKILL.md` §0 调度策略（补充快速本地只读检查例外），完整记录任务级 `readOnly: true`（内置硬阻断 vs 外部软约束）、端口自动发现与 Linux GUI 排障说明。

### v0.5.1 核心新特性

1. **专属托管 Worker 浏览器（`relay/browser.mjs`）与多标签页真并发连接池（`maxConcurrency = 3`）**：
   - **专属隔离 Worker 浏览器守护（`~/.gemini-bridge/browser-profile`）**：跨平台自动检测 Edge、Chromium、Brave 或 Chrome（`auto` 模式下优先 `Edge -> Chromium -> Brave -> Chrome`），使用独立 `--user-data-dir` + `--load-extension` 与防后台降频参数（`--disable-background-timer-throttling`、`--disable-renderer-backgrounding`、`--disable-backgrounding-occluded-windows`）启动，支持 `--start-minimized` 静默最小化、**7×24 自动守护崩溃拉起（Keepalive Watchdog）**与**来任务按需自动拉起（Auto-Launch on Task）**——**严格不传 `--remote-debugging-port`、`--enable-automation` 与 `--headless`**，既与你的日常主力浏览器彻底隔离，又能干净通过 Google 与 Cloudflare 登录校验。
   - **多标签页真并发连接池与人类标签页零劫持保护**：将 `tabPool: true` 扩展会话从单标签串行升级为**最多 `maxConcurrency` 个任务真并发（默认 `3`，可热配置 `1..8`）**，底层由 LRU 自动回收后台标签池（`maxPoolTabs` 默认 `6`，`1..12`）支撑。采用**两阶段错峰发射锁（Two-Stage Staggered Launch Lock）**（在提示词点击发送触发 `gb-ask-submitted` 后立即释放单平台发射门控，允许多个后台标签页同时流式生成；同一 `workerId` 的多轮追问仍在绑定标签页内严格串行），**绝不占用或跳走人类正在浏览/生成中的标签页**，并**自动识别并继承 Google `/u/<N>/` 多账号路径**（如 `https://gemini.google.com/u/1/app`，杜绝掉回 `/u/0/`）。
   - **Web 控制台与 CLI 一体化管控**：可在 `http://127.0.0.1:8765/` 的 **`#workerBrowserPanel`** 卡片一键点击 **启动专属浏览器**、**打开可视登录窗口**（首次扫码/登录账号）、**停止浏览器**、**回收空闲后台标签**，或使用 `npx gemini-bridge browser <start|stop|status>`、`npx gemini-bridge launch-browser` 以及 `setup.mjs --max-concurrency 3 --keepalive-browser`。
2. **免克隆 `npx gemini-bridge` 统一 CLI、宿主斜杠命令插件、开机常驻服务与专用浏览器启动器**：
   - 新增零依赖统一 CLI（`npx gemini-bridge` / `scripts/cli.mjs`）：涵盖 `setup`、`browser start|stop|status`、`plugin install|uninstall|status`（一键生成 Antigravity `~/.agents/skills/gb-*` 技能与 Claude Code `/gb*` 斜杠命令 + `haiku` 轻量转发 Subagent `~/.claude/agents/gb-worker.md`，避免巨量网页输出撑爆主上下文）、`daemon install|uninstall|status`（Linux `systemd --user` / macOS `launchd` / Windows 开机自启）、`launch-browser` 与 `pack-extension`（纯 Node 内置 `zlib` 跨平台扩展打包器）。
   - **`mcp/server.mjs` 懒启动中继（Lazy Relay Autostart）**：当本地中继未运行时（`127.0.0.1` `ECONNREFUSED`），Stdio MCP Server 会自动在后台拉起 `relay/server.mjs` 并无感重试完成调用。
3. **端口自动发现（`extension/relay-defaults.json`）与 6 大平台多浏览器会话池 + 自动故障转移**：
   - 原生支持 **6 大网页模型平台**：**Gemini**（`gemini.google.com`）、**ChatGPT**（`chatgpt.com`）、**Claude**（`claude.ai`）、**DeepSeek**（`chat.deepseek.com`）、**Kimi**（`kimi.com` / `kimi.moonshot.cn`）与 **Grok**（`grok.com`）。
   - 若默认 `8765` 端口被占用，`setup.mjs` 会自动挑选空闲端口并写入 `extension/relay-defaults.json`，浏览器扩展自动发现并重连，无需手动改弹窗。
   - 多会话连接池（`Map<sessionId, ExtSession>`）允许多个浏览器 Profile 同时在线（互不踢线），并支持 **`fallbackProviders` 跨平台 / 跨账号自动容灾切换**（遇到 `RATE_LIMITED`、`MODEL_CAP_REACHED`、`AUTH_REQUIRED`、`CAPTCHA_REQUIRED` 或 `NO_PROVIDER_TAB` 自动切换并记录 `failoverHistory`）。
4. **事件驱动单次回调等待（`wait: true` 默认值 + 第 6 个工具 `gemini_worker_wait`）与实时流式进度**：
   - `gemini_worker_submit` 与 `gemini_worker_followup` 默认开启 **`wait: true`**，基于中继零轮询事件回调（`GET /tasks/:id/wait`）单次调用直出最终结果；批量并发入队时可传 `wait: false` 并配合 `gemini_worker_wait` 唤醒——**彻底告别 `sleep` 与手动轮询循环**。
   - 浏览器端实时采集 `task.progress`（`phase` 阶段、`thoughtSummary` 思考摘要、`textLen`、`partialText` 增量文本），同步推送至 `GET /tasks/:id/stream`（SSE）、`agent/ask.mjs --stream`、Web 控制台以及 MCP `notifications/progress`。
5. **纯净非编码 Prompt 契约、高保真 HTML→Markdown / Artifact 提取与模型 / 思考等级 / 模式切换**：
   - 纯调研、问答与多模态任务不再注入 `[Worker Execution Contract]` 与本地路径；仅在绑定 `worktree` / `createWorktree` 或显式设置 `requireResultFile: true` 时启用编码契约。
   - 高保真 DOM 转 Markdown 引擎完整保留 ```` ```lang ```` 代码块围栏与前导缩进、标题、列表、表格及 `[标题](链接)` 引用，并结构化返回 `citations`（联网引用）、Canvas `artifacts`（代码/文档产物）与 `images`（生成图片）。
   - 支持按任务切换网页 **Model**（如 `Neon`、`Carbon`、`Hydrogen`、`pro`、`thinking`、`GPT-4o`）、**Thinking Level**（`low` / `medium` / `high` / `auto`）与 **Mode**（`deep_research` / `canvas` / `web_search`），内置 **Deep Research 研究计划卡自动确认**（自动点击 `"Start research"` / `"开始研究"`）、交互式澄清卡识别（`interactiveCard` / `NEEDS_INPUT`）以及 `/probe` `health` 健康度评分。
6. **中继原生 Git Worktree 生命周期管理 & 内置 OpenAI / Anthropic `/v1` 本地 IDE 网关**：
   - 提供 `GET /worktrees`、`GET /worktrees/:id/diff`、`POST /worktrees/:id/merge` 与 `DELETE /worktrees/:id`（及 Web 控制台可视化彩色 Diff / 一键 Merge / 清理面板）。
   - 内置本地 `/v1` 网关同时暴露 **OpenAI 兼容接口**（`GET /v1/models`、`POST /v1/chat/completions` JSON + SSE 流式）与 **Anthropic 兼容接口**（`POST /v1/messages` JSON + SSE 流式 `thinking` 块、`POST /v1/messages/count_tokens`），支持多轮对话自动复用同一浏览器标签页：
     - **多步自主改代码 / 跑测试**：使用 **Stdio Worker MCP + 内置 Workspace MCP（`createWorktree: true`）**；
     - **IDE `/model` 下拉框对话 / 深度推理 / 代码审查**：直接接入 **本地 `/v1` IDE 网关**（Cursor、Cline、Continue、Claude Code）。
7. **可插拔 / 混合网页→本地 MCP 模式（强兼容 `@webcodex` 等外部 MCP + 内置 `8766`）与中英双语（`EN` / `中文`）Web 控制台**：
   - **三模可插拔网页→本地 MCP 架构**：支持在 **内置 Workspace MCP**（`builtin`，端口 `8766`）、**复用外部第三方 MCP 强兼容模式**（`external`，一键复用 **`@webcodex`**、`@filesystem`、`@desktop-commander` 等已有连接器；支持 `GET /connectors/detect` 安全自动发现本地 MCP 名称与存活状态、`prefixScope: "coding" | "always"` 智能仅在代码/文件任务注入 `@webcodex` 前缀以保持普通问答纯净，以及针对限制项目外写入的外部 MCP 自动解析内联 ```` ```json ```` 结果摘要为 `task.resultJson`）与 **纯网页对话模式**（`none`）之间自由切换。
   - **内置 `EN` / `中文` 双语控制台即时切换**：顶部集成无刷新语言切换器（`#langSwitcher`），支持 `?lang=zh|en` 参数、`localStorage`（`gb_ui_lang`）持久化以及浏览器系统语言自动识别。
8. **零信任本地环回防劫持与公网隧道 OAuth Owner Token 安全加固**：
   - 本地中继（`127.0.0.1`）强制校验 HTTP `Origin`、`Sec-Fetch-Site`、变更请求 `Content-Type: application/json`（拒绝跨站表单与 `text/plain` CSRF，返回 `403 FORBIDDEN_ORIGIN` / `415 INVALID_CONTENT_TYPE`）以及 `/ws` WebSocket 升级 `Origin`，即使未设置 `GB_TOKEN` 也能彻底阻断恶意网页跨站调用。
   - 当通过公网隧道/反向代理访问 `/oauth/authorize` 授权页时，强制要求输入并常量时间比对 **Workspace Owner Token**（否则拒绝签发授权码并返回 `403 OWNER_TOKEN_REQUIRED`），且未鉴权的公网代理 `GET /health` 自动擦除宿主机路径。

<details>
<summary><strong>v0.5.0 核心特性回顾（完整保留）</strong></summary>

1. **内置零依赖 OAuth 2.0 授权服务（`remote-mcp/oauth.mjs`）**：完整实现 RFC 9728、RFC 8414、RFC 7591 动态客户端注册（`POST /oauth/register`）、暗色授权确认页（`/oauth/authorize`）及 PKCE S256 + Refresh Token（`POST /oauth/token`），同时兼容 Bearer Token 与密钥路径 `/s/<token>/mcp`。
2. **实时 MCP 工具审计日志与彩色 Diff 预览（`http://127.0.0.1:8765/`）**：所有工具调用实时记入 `.gemini-bridge/mcp-audit.jsonl`，支持展开查看 `edit_file` / `write_file` 统一 Diff。
3. **一键只读 / 完全读写安全模式切换（`remoteMcpReadOnly` / `GB_REMOTE_READONLY=1`）**：无需重启即可热拦截 `write_file`、`edit_file`、`run_command`（返回 `READ_ONLY_MODE`）。
4. **多项目工作区清单（`GET/POST /projects` + 第 7 个工具 `list_projects`）**：管理多个仓库并展示实时 Git 分支徽章，运行中任务的 `git worktree` 沙箱锁定始终保持最高优先级。
5. **托管 Cloudflare 隧道（免账号 Quick Tunnel + 永久域名 Pro Named Tunnel）**：支持自动下载 `cloudflared` 一键生成 `trycloudflare.com` 公网地址，或绑定 `GB_TUNNEL_TOKEN` + `GB_TUNNEL_PUBLIC_URL`。

</details>

> **风控与合规提示**：网页端自动化属于非官方用法，请仅用于**个人低频辅助**，并**避免使用主力账号**。中继与扩展内置**受控多标签页并发（默认 `maxConcurrency = 3`，`1..8`，同 `workerId` 自动串行，旧版会话兼容 `1x` 串行）**、**两阶段错峰发射锁 + 随机冷却间隔**（`GB_MIN_INTERVAL_MS=15000` + `GB_JITTER_MS=15000`）以及**默认每日 100 次调用上限**（`GB_DAILY_LIMIT=100`）。

---

## 1. 整体架构

```text
本地调度 Agent / IDE (Antigravity / Claude Code / Codex / Cursor / Cline / Continue)
  │
  ├── [自主编码 Subagent 模式] Stdio MCP (6 个工具，默认 wait:true + notifications/progress)
  │     └── mcp/server.mjs（遇 ECONNREFUSED 自动后台拉起中继）
  │
  └── [IDE /model 对话与审查模式] OpenAI & Anthropic 兼容本地网关
        └── /v1/models, /v1/chat/completions (SSE), /v1/messages (SSE + thinking 思考块)
  │
  ▼  HTTP 127.0.0.1:8765（零信任 Origin / Sec-Fetch-Site / JSON Content-Type 防护）
本地中继 + 专属浏览器守护 + Worktree 管理器 + /v1 网关 (relay/server.mjs + browser.mjs + worktree.mjs + gateway.mjs)
  ├── 本地 Web 管理控制台 http://127.0.0.1:8765/ (relay/ui.html，零外部依赖，内置 EN / 中文 双语切换)
  │     ├── 专属托管 Worker 浏览器与多标签并发池面板 (#workerBrowserPanel：7×24 保活、可视登录窗口、并发槽位与空闲标签回收)
  │     ├── 多浏览器会话池、6 大平台、模型/思考等级/模式选择与实时流式进度面板
  │     ├── 网页→本地 MCP 连接模式面板（内置 8766 · 复用外部 @webcodex 强兼容模式 · 纯网页对话）
  │     ├── Git Worktrees 面板（彩色 Diff 预览、一键 Merge 合入与分支清理）
  │     ├── 多项目工作区清单、一键 Read-Only 只读开关与实时 MCP 审计 Diff 面板
  │     └── 托管 Cloudflare 隧道 & 本地 /v1 IDE 网关一键接入卡片
  ├── 专属 Worker 浏览器守护 (~/.gemini-bridge/browser-profile，Edge/Chromium/Brave/Chrome，零 CDP 自动化标记)
  ├── 多槽位并发调度器 (maxConcurrency=3，错峰发射锁) + 跨平台自动故障转移 (fallbackProviders)
  ├── 事件驱动零轮询等待 (/tasks/:id/wait) & 实时 SSE 进度流 (/tasks/:id/stream)
  └── 自适应 Prompt 契约（问答/调研发送纯净 Prompt；绑定 Worktree 时注入编码执行契约）
  │
  ▼  WebSocket ws://127.0.0.1:8765/ws（通过 extension/relay-defaults.json 自动发现端口）
浏览器扩展 (extension/background.js + extension/content.js, Manifest V3)
  ├── 6 大网页平台适配器：Gemini · ChatGPT · Claude · DeepSeek · Kimi · Grok
  ├── 多标签 Worker 连接池（maxPoolTabs=6 LRU 回收、绝不劫持人类前台页、自动继承 Google /u/<N>/ 多账号路径、gb-ask-submitted 两阶段锁）
  ├── 模型 / 思考等级 / 功能模式（deep_research · canvas · web_search）自动切换
  ├── 高保真 HTML→Markdown 提取（保留 ```lang 代码围栏与缩进、表格、citations、Canvas artifacts、images）
  ├── 实时 task.progress 遥测（phase / thoughtSummary / partialText）+ /probe health 诊断
  └── 常驻 autoAllow（自动放行 MCP 权限卡 + Deep Research“开始研究 / Start research”计划确认卡）
  │
  ▼  Custom MCP Connector（托管 Cloudflare Quick/Named 隧道、Tailscale Funnel 或 ngrok HTTPS）
内置 Streamable HTTP Workspace MCP (remote-mcp/server.mjs + oauth.mjs + tools.mjs, 127.0.0.1:8766)
  ├── 7 个工具：list_dir / search_files / read_file / write_file / edit_file / run_command / list_projects
  ├── 三重鉴权：OAuth 2.0 PKCE S256（公网隧道强制校验 Owner Token）、Bearer (/mcp) 或密钥路径 (/s/<token>/mcp)
  ├── 安全隔离：动态 Worktree 沙箱锁定（最高优先级）+ 多项目 project 选择器 + Read-Only 只读保护
  └── 审计与隐私：实时统一 Diff 审计 (.gemini-bridge/mcp-audit.jsonl) + 公网 /health 路径自动脱敏
```

---

## 2. 目录结构

```text
gemini-bridge/
├── package.json              # 零依赖 ESM 包定义 ("dependencies": {}) 与 `gemini-bridge` CLI 入口
├── .github/workflows/ci.yml  # GitHub Actions 跨平台矩阵 CI（Ubuntu/macOS/Windows, Node 22, 零 npm install）
├── extension/                # Chrome / Edge / Brave / Chromium Manifest V3 扩展 (v0.5.2)
│   ├── manifest.json         # 支持 6 大平台：Gemini / ChatGPT / Claude / DeepSeek / Kimi / Grok
│   ├── relay-defaults.json   # setup.mjs 自动写入的中继端口发现配置
│   ├── background.js         # 多标签并发 Worker 池（LRU 回收、/u/<N>/ 多账号继承、人类标签隔离与两阶段发射锁）
│   ├── content.js            # 多平台适配器、isGenerating 瞬时探测、gb-ask-submitted 信号、高保真 Markdown 与 autoAllow
│   └── popup.html / popup.js # 状态面板（活跃/托管后台标签计数、一键清理空闲后台标签页、今日配额与冷却区间）
├── relay/
│   ├── server.mjs            # 本地中继（HTTP API + 多槽位并发 WS 池 + 专属浏览器 API + CSRF 防护 + SSE + 审计）
│   ├── browser.mjs           # 零依赖专属 Worker 浏览器生命周期与 7×24 守护保活管理 (~/.gemini-bridge/browser-profile)
│   ├── task-store.mjs        # 持久化 Worker/Task/配置状态、容量上限清理与自适应 Prompt 契约
│   ├── worktree.mjs          # 中继原生 Git Worktree 生命周期管理（创建、列表、Diff、Merge、删除）
│   ├── gateway.mjs           # OpenAI (/v1/chat/completions, /v1/models) & Anthropic (/v1/messages) 网关
│   ├── ui.html               # 零依赖中英双语（EN / 中文）本地 Web 管理控制台（挂载在 /）
│   └── ws.mjs                # 零依赖 RFC 6455 WebSocket 服务端
├── remote-mcp/
│   ├── server.mjs            # Streamable HTTP Workspace MCP 服务端（默认 8766，含公网 /health 路径脱敏）
│   ├── oauth.mjs             # OAuth 2.0 授权服务（RFC 9728/8414/7591 + PKCE S256 + 隧道 Owner Token 校验）
│   └── tools.mjs             # 7 个沙箱化工作区工具、Worktree 锁定、只读模式与 Diff 审计
├── mcp/
│   └── server.mjs            # 零依赖 stdio MCP Server（6 个 Worker 工具 + 中继懒启动 + 实时进度通知）
├── agent/
│   └── ask.mjs               # CLI 客户端（--wait, --stream, --mode, --model, --thinking-level, --fallback, --worktrees）
├── scripts/
│   ├── cli.mjs               # 统一 `gemini-bridge` CLI（setup, browser, plugin, daemon, launch-browser, pack-extension）
│   ├── setup.mjs             # 自动端口发现部署脚本（中继 + --max-concurrency + --keepalive-browser + MCP + SKILL.md）
│   ├── plugin-install.mjs    # 一键生成 Antigravity & Claude Code 斜杠命令与 haiku 轻量 Subagent
│   └── daemon.mjs            # 跨平台开机常驻服务安装器（systemd / launchd / Windows 启动项）
├── tests/
│   ├── protocol-test.mjs     # 中继协议与限频回归测试
│   ├── worker-test.mjs       # 异步 Worker + 会话复用 + 附件 + MCP stdio 集成测试
│   ├── remote-mcp-test.mjs   # 内置 Workspace MCP、Web UI、热配置与 Worktree 沙箱测试
│   ├── v05-features-test.mjs # OAuth 2.0 PKCE、只读模式、多项目清单与审计 Diff 测试
│   ├── v051-ux-test.mjs      # 端口自动发现、wait:true 回调、纯净 Prompt 与模型/思考等级测试
│   ├── v051-roadmap-test.mjs # CSRF/OAuth 安全、多会话容灾、SSE 流、/worktrees、/v1 网关与 CLI 全链路测试
│   └── e2e-chrome.mjs        # 真实 Chrome + 本地夹具页 E2E 测试
├── SKILL.md                  # Agent Skill 规范（一句话自动部署 + 调度优先编排手册）
├── start-relay.cmd           # Windows 快速启动中继
├── gemini-ask.cmd            # Windows CLI 快捷脚本
├── LICENSE                   # MIT 协议
└── .gitignore
```

**环境要求**：**Node.js ≥ 18**（推荐 ≥ 22，使用内置 `fetch`、`WebSocket` 与 `zlib`，**零 `npm install` 依赖**），以及 **Chrome、Edge、Brave 或 Chromium** 浏览器。

---

## 3. 快速开始

### 方式 0：免克隆 `npx gemini-bridge` 一键启用（最快）

直接通过 `npx` 运行（或在克隆仓库内运行 `node scripts/cli.mjs`）：

```bash
# 1. 自动寻找空闲端口、后台启动中继（3 并发标签槽位 + 7×24 专属托管浏览器保活），并注册 MCP 与 SKILL.md
npx gemini-bridge setup --workspace /path/to/your/repo --prefix @workspace --max-concurrency 3 --keepalive-browser

# 2. 查看或管控专属隔离 Worker 浏览器（~/.gemini-bridge/browser-profile，零 CDP 标记！）
npx gemini-bridge browser status
npx gemini-bridge browser start --browser auto --minimized
# 首次登录账号？弹出可视登录窗口（或在 http://127.0.0.1:8765/ 点击“打开可视登录窗口”）：
npx gemini-bridge launch-browser --provider gemini

# 3. （可选）为 Antigravity 与 Claude Code 一键安装 `/gb*` 斜杠命令及轻量转发 Subagent
npx gemini-bridge plugin install

# 4. （可选）注册为操作系统后台常驻服务（systemd --user / launchd / Windows 启动项）
npx gemini-bridge daemon install
```

你也可以直接对本地 Agent 说一句话：

> **“按 `SKILL.md` 帮我部署并启用 gemini-bridge。”**

---

### 手动 3 步部署

#### 第一步：运行引导脚本或直接启动本地中继
```bash
node scripts/setup.mjs --workspace /path/to/repo --prefix @workspace
# 或在前台直接启动中继：
node relay/server.mjs
```
- 若默认 `8765` 端口已被占用，`setup.mjs` 会自动选择空闲端口并更新 `extension/relay-defaults.json`，浏览器扩展会自动识别该端口。
- 在浏览器打开输出提示的**本地 Web 管理控制台**（默认 **`http://127.0.0.1:8765/`**；自动根据浏览器语言识别中文/英文，支持顶部 **EN / 中文** 一键无刷新切换并自动持久化至 `localStorage`）。

#### 第二步：加载浏览器扩展（或用 `launch-browser` 一键拉起）
- 运行 `node scripts/cli.mjs launch-browser --provider gemini`，**或者**在主力浏览器手动加载一次：
  1. 打开 `chrome://extensions` 或 `edge://extensions`，开启 **开发者模式（Developer mode）**；
  2. 点击 **加载已解压的扩展程序（Load unpacked）**，选择 `extension/` 目录（也可用 `npm run pack:extension` 导出干净的 `.zip` 包）；
  3. 登录任意支持的平台：`gemini.google.com`、`chatgpt.com`、`claude.ai`、`chat.deepseek.com`、`kimi.com` 或 `grok.com`。

#### 第三步：验收连接与 DOM 健康度
在本地 Web 管理控制台点击 **Probe**，或运行：
```bash
node agent/ask.mjs --status
node agent/ask.mjs --probe --provider gemini
node agent/ask.mjs --probe-models
```
确认 `extensionConnected` 为 `true`、`editor` 非空且 `health.status` 为 `"ok"` 即表示就绪。

---

## 4. 可插拔网页→本地 MCP（强兼容 `@webcodex` 等外部 MCP / 内置 Workspace MCP）与中英双语控制台

Gemini Bridge 提供**可插拔 / 混合网页→本地 MCP 架构**，可在**中英双语（`EN` / `中文`）本地 Web 管理控制台**（`http://127.0.0.1:8765/`，支持浏览器语言自动检测与 `localStorage` 记忆）、`scripts/setup.mjs` 或单次任务参数中自由选择：

### 模式 A：一键复用已有第三方外部 MCP 连接器（如 `@webcodex`、`@filesystem`、`@desktop-commander`）

如果你已经在 Gemini / ChatGPT / Claude 网页端配置过 **`@webcodex`** 等第三方本地代码连接器，无需重复开隧道，可直接**一键无缝复用**：

1. 在 Web 控制台（`http://127.0.0.1:8765/`）的 **网页→本地 MCP 连接模式** 面板切换到 **复用外部 MCP（如 `@webcodex`）**——可直接点击 `GET /connectors/detect` 自动扫描出的本地 MCP 标签（仅安全扫描服务名与本地端口存活状态，绝不读取任何密钥），并将**连接器前缀注入范围**设为 **仅代码与文件任务自动加前缀（`coding`）** 或 **所有任务均加前缀（`always`）**；也可通过命令行一键配置：
   ```bash
   node scripts/setup.mjs --connector @webcodex --prefix-scope coding
   ```
2. 提交编码任务时指定目标项目目录或 Worktree（`connector: "@webcodex"`、`projectDir: "/path/to/repo"`、`codingTask: true`，或 CLI `--connector @webcodex --project-dir /path/to/repo --coding`）：
   - 在 `prefixScope: "coding"` 模式下，普通问答与 Deep Research 调研保持 100% 纯净无前缀，仅在代码/文件任务上自动注入 `@webcodex` 并切换为**外部沙箱兼容执行契约**（自动从回复末尾的内联 ```` ```json ```` 代码块提取结构化 `task.resultJson`，无需向项目目录外的 `.gemini-bridge/results/` 写文件）。
   - 浏览器扩展的 `autoAllow` 引擎同样会自动放行 `webcodex` 等外部 MCP 工具调用确认卡片。

### 模式 B：使用开箱即用的内置 Streamable HTTP Workspace MCP（`remote-mcp/server.mjs`，端口 `8766`）

若你希望零外部组件开箱即用，Gemini Bridge 内置了完整的 **Streamable HTTP Workspace MCP Server**（`remote-mcp/server.mjs`），原生集成 **OAuth 2.0 PKCE**、**托管 Cloudflare 隧道**、**一键只读保护**、**多项目清单**与**实时审计 Diff 面板**：

1. **打开本地 Web 管理控制台**（`http://127.0.0.1:8765/`），设置默认 **Workspace Root** 或在 **Project Inventory** 登记多个本地仓库。
2. **一键启动 Workspace MCP**（默认监听 `http://127.0.0.1:8766`；静态令牌持久化于 `.gemini-bridge/remote-mcp.json`，OAuth 状态持久化于 `.gemini-bridge/oauth.json`）。
3. **通过托管 Cloudflare 隧道暴露 HTTPS**：
   - 在 Web 控制台点击 **Start Tunnel** 一键生成免账号 **Quick Tunnel**（`https://<random>.trycloudflare.com`），或配置 `GB_TUNNEL_TOKEN` + `GB_TUNNEL_PUBLIC_URL` 使用永久固定域名 **Pro Named Tunnel**。
4. **在网页端添加 Custom MCP Connector**：
   - **OAuth 2.0（PKCE S256 + 动态注册）**：填入 `https://<你的隧道域名>/mcp`。
     - **公网隧道 Owner Token 强校验（`v0.5.1`）**：当通过公网隧道/代理访问 `/oauth/authorize` 授权确认页时，必须输入本地 Web 控制台中显示的 **Workspace Owner Token** 才能批准授权，彻底防止他人扫到隧道地址后越权接入！
   - **密钥路径地址**：`https://<你的隧道域名>/s/<token>/mcp`
   - **标准 Bearer 地址**：`https://<你的隧道域名>/mcp`（请求头 `Authorization: Bearer <token>`）

### 内置 7 个工作区工具

| 工具名 | 说明 |
| :--- | :--- |
| `list_dir` | 列出指定深度的目录与文件（自动跳过 `.git` 和 `node_modules`，支持可选 `project`） |
| `search_files` | 在工作区 UTF-8 文本文件中执行正则或子串搜索（支持可选 `project`） |
| `read_file` | 按行号范围读取文件内容（1-based 闭区间，带体积上限保护，支持可选 `project`） |
| `write_file` | 在工作区内新建或覆写 UTF-8 文件（只读模式下禁用） |
| `edit_file` | 对工作区文件执行精确字符串替换并生成彩色统一 Diff 审计（只读模式下禁用） |
| `run_command` | 严格在工作区目录内执行终端命令（内置超时与输出截断保护；只读模式下禁用） |
| `list_projects` | 返回已登记的多项目清单（含存在性与实时 Git 分支）、当前锁定 Worktree、默认工作区与只读状态 |

---

## 5. 接入本地 Agent 与 IDE（Stdio MCP、Skill、`/v1` 网关与 CLI）

### 两种核心接入模式定位

| 场景 | 推荐接入方式 | 原因 |
| :--- | :--- | :--- |
| **多步自主编码、重构与跑测试修 Bug** | **Stdio MCP（`gemini-bridge-worker`）+ 内置 Workspace MCP（`createWorktree: true`）** | 自动创建并锁定独立 `git worktree` 沙箱，自动放行工具权限卡，完成后通过 `/worktrees` 审查彩色 Diff 并一键合入。 |
| **Deep Research 深度研究、Canvas 产物与多模态审查** | **Stdio MCP（`mode: "deep_research"` / `attachments`）或 CLI（`--stream`）** | 发送无污染纯净 Prompt，自动确认 Deep Research“开始研究”计划卡，实时推送思考摘要并完整保留 Markdown 代码块与联网 `citations`。 |
| **IDE `/model` 下拉框交互问答、推理与代码 Review** | **内置 OpenAI / Anthropic `/v1` 本地网关（`http://127.0.0.1:8765/v1`）** | 直接在 Cursor、Cline、Continue、Claude Code 中按标准 `/v1/chat/completions` 或 `/v1/messages` 流式对话，多轮自动复用同一网页标签页。 |

### 方式 A：作为 Local Stdio MCP Server 注册（6 个工具 + 自动懒启动中继）

`npx gemini-bridge setup` 会自动合并配置；也可手动写入 MCP 配置文件（Antigravity `~/.gemini/config/mcp_config.json`、Cursor `~/.cursor/mcp.json`、Claude Code、Codex）：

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

**暴露的 6 个本地 MCP 工具**：
- `gemini_worker_submit`：提交任务（`prompt`，`wait`：**默认 `true`** 事件驱动等待完成；`provider`：`"gemini" | "chatgpt" | "claude" | "deepseek" | "kimi" | "grok"`；`fallbackProviders`：跨平台容灾列表如 `["chatgpt", "claude"]`；`model`：如 `"Neon" | "Carbon" | "Hydrogen" | "pro" | "thinking" | "GPT-4o"`；`thinkingLevel`：`"low" | "medium" | "high" | "auto"`；`mode`：`"default" | "deep_research" | "canvas" | "web_search"`；以及 `attachments`、`createWorktree`、`repo`、`worktree`、`branch`、`requireResultFile`、`promptPrefix`、`workerId`、`newChat`、`timeoutMs`）。
- `gemini_worker_wait`：针对 `wait: false` 批量入队任务的零轮询事件回调等待工具（`taskId`, `timeoutMs`），等待期间实时推送 MCP `notifications/progress`（含 `phase`、`thoughtSummary`、`textLen`、`partialText`）。
- `gemini_worker_status`：非阻塞即时快照查询（返回 `status`、`progress`、`activeModel`、`activeThinkingLevel`、`mode`、`failoverHistory`、`citations`、`artifacts`、`images`、`interactiveCard`、`resultJson`、`text`）。
- `gemini_worker_followup`：在已有 `workerId` 绑定的原网页对话中继续追问返工（默认 **`wait: true`** 单次返回结果，自动继承 `provider`、`geminiUrl`、`worktree`、`model`、`thinkingLevel` 与 `mode`）。
- `gemini_worker_list`：列出已知 Worker 与最近任务。
- `gemini_worker_cancel`：取消仍在排队中的任务。

### 方式 B：一键宿主斜杠命令插件 + 常驻调度优先规则

运行 `npx gemini-bridge plugin install` 即可自动安装 `/gb`、`/gb-gemini`、`/gb-chatgpt`、`/gb-research` 快捷命令（以及 Claude Code 专用的 `haiku` 轻量转发器 `gb-worker`），并建议将以下规则贴入全局或项目 `AGENTS.md` / `GEMINI.md` / `CLAUDE.md`：

```markdown
## Subagent 调度规则（gemini-bridge v0.5.2）
- 本地 Agent 默认作为调度器（Orchestrator）：负责需求拆解、派单给 `gemini-bridge-worker`、审查 `git diff` / `resultJson` / `citations` 并完成合入。
- 遇到重执行任务（多文件编码、重构、补测试、Deep Research 深度调研、图片/PDF/音视频多模态分析），优先调用 `gemini_worker_submit`（改代码开启 `createWorktree: true`；深度调研开启 `mode: "deep_research"`）。
- 事件驱动等待（严禁使用 `sleep` 或手动轮询循环！）：`gemini_worker_submit` 与 `gemini_worker_followup` 默认 `wait: true`，单次调用即可直接拿到最终结果；若需批量并发入队，传 `wait: false` 后再用 `gemini_worker_wait` 阻塞等待。
- 需要修改或返工时，调用 `gemini_worker_followup` 复用同一个 `workerId` 会话。
- 仅在简单单行修改、所有平台均离线/触达配额上限（`DAILY_LIMIT_EXCEEDED`）或用户明确要求本地直出时，才由本地 Agent 直接执行。
```

### 方式 C：内置本地 OpenAI & Anthropic `/v1` IDE 网关

将任意兼容 OpenAI 或 Anthropic 协议的客户端指向本地中继（`http://127.0.0.1:8765`；若配置了 `GB_TOKEN`，通过 `Authorization: Bearer <token>` 或 `x-api-key` 传入）：

- **模型列表**：`GET http://127.0.0.1:8765/v1/models`
- **OpenAI Chat Completions（Cursor / Cline / Continue）**：`POST http://127.0.0.1:8765/v1/chat/completions`（支持 `stream: true` 实时 SSE 增量输出）
- **Anthropic Messages API**：`POST http://127.0.0.1:8765/v1/messages`（支持 `stream: true` SSE 与 `thinking` 思考内容块，另含 `POST /v1/messages/count_tokens`）

### 方式 D：CLI 命令行调用（`npx gemini-bridge` 与 `agent/ask.mjs`）

```bash
# 单次等待完成的自主编码任务（含跨平台自动容灾、思考等级控制与实时流式进度）
node agent/ask.mjs --submit --wait --stream --provider gemini --fallback chatgpt,claude \
  --model Neon --thinking-level high --prefix @workspace \
  --worktree /path/to/worktree "实现 OAuth 刷新令牌轮换并跑通单元测试"

# Deep Research 深度研究（自动点击“开始研究”计划确认卡 + 高保真 Markdown 引用提取）
node agent/ask.mjs --submit --wait --stream --provider gemini --mode deep_research \
  "对比 WebTransport 与 WebSocket 在弱网移动端的尾延迟表现并附上引用链接"

# Claude 或 ChatGPT 多模态本地附件审查
node agent/ask.mjs --submit --wait --provider claude --file ./ui.png --file ./spec.pdf \
  "对照需求文档逐条列出截图中的 UI 差异"

# 查看中继托管的 Git Worktrees（也可在 Web 控制台查看彩色 Diff / 一键 Merge / 删除）
node agent/ask.mjs --worktrees

# 管控专属托管 Worker 浏览器或停止保活
npx gemini-bridge browser status
npx gemini-bridge browser start --browser edge --minimized --keepalive
npx gemini-bridge browser stop

# 将 MV3 扩展打包为干净的跨平台 ZIP 发行包
npx gemini-bridge pack-extension --out ./dist/gemini-bridge-extension.zip
```

---

## 6. 常用环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GB_PORT` | `8765` | 本地中继、Web 控制台与 `/v1` 网关监听端口（仅绑定 `127.0.0.1`） |
| `GB_TOKEN` | *(空)* | 可选访问令牌；启用后对中继 HTTP、`/v1` 网关（`Bearer` / `x-api-key`）及 WebSocket 生效 |
| `GB_MIN_INTERVAL_MS` | `15000` | 冷却 / 同平台错峰发射基准间隔（毫秒，支持 Web 控制台热修改） |
| `GB_JITTER_MS` | `15000` | 附加随机抖动上限（毫秒，支持 Web 控制台热修改） |
| `GB_MAX_CONCURRENCY` | `3` | 单个 `tabPool` 浏览器会话允许的最大并行任务槽位数（`1..8`，支持 Web 控制台热修改） |
| `GB_MAX_POOL_TABS` | `6` | 扩展后台自动创建的 Worker 标签池容量上限（`1..12`，超出按 LRU 自动回收空闲标签） |
| `GB_BROWSER_BIN` | *(自动探测)* | 可选指定专属 Worker 浏览器可执行文件路径（默认按 `Edge -> Chromium -> Brave -> Chrome` 自动优选） |
| `GB_BROWSER_PROFILE_DIR` | `~/.gemini-bridge/browser-profile` | 专属 Worker 浏览器独立 `--user-data-dir` 路径（POSIX `0700` 权限，零 CDP 标记） |
| `GB_WORKER_BROWSER_KEEPALIVE` | *(未启用)* | 设为 `1` 时中继启动即自动拉起专属 Worker 浏览器，并在崩溃/关闭时 7×24 自动守护重启 |
| `GB_WORKER_BROWSER_AUTOLAUNCH` | *(未启用)* | 设为 `1` 时若来任务时无在线扩展会话，自动按需拉起专属浏览器并等待重连 |
| `GB_DAILY_LIMIT` | `100` | 每日调用上限（设为 `0` 关闭限制，支持 Web 控制台热修改） |
| `GB_MAX_TASKS` | `500` | 历史任务保留上限（自动清理最旧的已结束任务及 `.gemini-bridge/results/<id>.json`） |
| `GB_PROMPT_PREFIX` | *(空)* | 异步任务自动添加的首行连接器前缀（如 `@workspace`，支持 Web 控制台热修改） |
| `GB_WORKSPACE_DIR` | *(当前目录)* | 空闲时内置 Workspace MCP 的默认工作区根目录（支持 Web 控制台热修改） |
| `GB_REMOTE_HOST` | `127.0.0.1` | 内置 Workspace MCP 服务端（`remote-mcp/server.mjs`）监听地址 |
| `GB_REMOTE_PORT` | `8766` | 内置 Workspace MCP 服务端监听端口 |
| `GB_REMOTE_TOKEN` | *(自动生成)* | Workspace MCP 静态令牌暨 Owner Token；默认自动生成并持久化到 `.gemini-bridge/remote-mcp.json` |
| `GB_REMOTE_READONLY` | *(未启用)* | 设为 `1` 时启用只读安全模式（拦截 `write_file`、`edit_file`、`run_command`；支持 Web 控制台一键热切换） |
| `GB_OAUTH_REQUIRE_TOKEN` | *(未启用)* | 设为 `1` 时即使在本地直连环回地址下也强制 `/oauth/authorize` 校验 Workspace Owner Token |
| `GB_TUNNEL_TOKEN` | *(空)* | 可选 Cloudflare 固定隧道 Token（进阶固定域名模式） |
| `GB_TUNNEL_PUBLIC_URL` | *(空)* | 可选永久 HTTPS 域名（如 `https://mcp.yourdomain.com`），配合 `GB_TUNNEL_TOKEN` 使用 |
| `GB_CLOUDFLARED_BIN` | *(自动)* | 可选 `cloudflared` 二进制路径（默认检测系统 `PATH` 或自动下载至 `.gemini-bridge/bin/`） |
| `GB_REMOTE_NO_AUTH` | *(未启用)* | 仅限本地调试：设为 `1` 时关闭 Workspace MCP 令牌与 OAuth 校验 |
| `GB_MAX_ATTACHMENTS` | `10` | 单次请求最大附件数量 |
| `GB_MAX_FILE_MB` | `20` | 单附件最大体积（MB） |
| `GB_STATE_DIR` | `.gemini-bridge` | `state.json`、`remote-mcp.json`、`oauth.json`、`mcp-audit.jsonl` 与 `results/*.json` 持久化目录 |

---

## 7. 运行自动化测试

全部 6 套自动化测试套件均使用独立临时端口与临时状态目录（零 `npm install` 依赖，不会干扰正在运行的中继服务）：

```bash
npm test
# 或单独运行各测试套件：
node tests/protocol-test.mjs
node tests/worker-test.mjs
node tests/remote-mcp-test.mjs
node tests/v05-features-test.mjs
node tests/v051-ux-test.mjs
node tests/v051-roadmap-test.mjs
```

---

## 开源协议

[MIT](LICENSE)
