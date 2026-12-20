#!/usr/bin/env node
// Gemini Bridge - CLI client for local agents / humans.
// Talks only to the local relay over HTTP on 127.0.0.1.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_RELAY_DEFAULTS_FILE = path.resolve(__dirname, '..', 'extension', 'relay-defaults.json');
const DEFAULT_RELAY_URL = 'http://127.0.0.1:8765';

const SUPPORTED_PROVIDERS = ['gemini', 'chatgpt', 'claude', 'deepseek', 'kimi', 'grok'];
const SUPPORTED_MODES = ['default', 'deep_research', 'canvas', 'web_search'];

export function discoverRelayUrl({
  explicitRelay = '',
  env = process.env,
  defaultsFile = DEFAULT_RELAY_DEFAULTS_FILE,
} = {}) {
  const explicit = String(explicitRelay || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');

  const envRelay = env && env.GB_RELAY ? String(env.GB_RELAY).trim() : '';
  if (envRelay) return envRelay.replace(/\/+$/, '');

  const envPortRaw = env && env.GB_PORT ? String(env.GB_PORT).trim() : '';
  if (envPortRaw) {
    const envPort = Number(envPortRaw);
    if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) {
      return 'http://127.0.0.1:' + envPort;
    }
    return 'http://127.0.0.1:' + envPortRaw;
  }

  try {
    if (defaultsFile && fs.existsSync(defaultsFile)) {
      const raw = fs.readFileSync(defaultsFile, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.relayUrl === 'string' && parsed.relayUrl.trim()) {
          const u = new URL(parsed.relayUrl.trim());
          const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
          const isSupportedProto = u.protocol === 'ws:' || u.protocol === 'wss:' || u.protocol === 'http:' || u.protocol === 'https:';
          if (isLoopback && isSupportedProto) {
            const port = Number(u.port);
            if (Number.isInteger(port) && port >= 1 && port <= 65535) {
              return 'http://127.0.0.1:' + port;
            }
          }
        }
      }
    }
  } catch (_) {
    // Ignore unreadable or malformed relay-defaults.json and fall back to default
  }

  return DEFAULT_RELAY_URL;
}

const HELP = `Gemini Bridge CLI (v0.5.2)

用法:
  node agent/ask.mjs "你的问题" [选项]
  node agent/ask.mjs --probe            # 诊断页面：输入框/发送按钮/回复容器/健康状态是否可识别
  node agent/ask.mjs --probe-models     # 诊断模型菜单与思考等级子菜单结构（只读检测后自动关闭）
  node agent/ask.mjs --status           # 查看中继与多会话扩展池连接状态
  node agent/ask.mjs --cleanup          # 关闭扩展自己新开的后台标签页
  node agent/ask.mjs --click-permission always --yes   # 点击当前标签页权限询问里的“始终允许”
  node agent/ask.mjs --submit [选项] "任务提示"        # 异步提交 worker 任务（POST /tasks）
  node agent/ask.mjs --task <taskId> [--wait|--stream] # 查询或等待异步任务状态与结果
  node agent/ask.mjs --followup <workerId> "追问内容"  # 向已有 worker 发送追问（POST /workers/:id/followup）
  node agent/ask.mjs --workers                         # 列出所有 worker（GET /workers）
  node agent/ask.mjs --worktrees                       # 列出受管 git worktree（GET /worktrees）
  echo "问题" | node agent/ask.mjs      # 从标准输入读取问题

选项:
  --new-chat          先点“新聊天”再提问（开启新对话；默认复用当前对话以降低风控）
  --no-new-chat       在当前对话里继续提问（默认，保留上下文）
  --new-tab           让扩展新开一个后台标签页来执行本次命令
  --no-auto-allow     仅在本次 ask 期间暂停常驻自动授权 watcher
  --timeout <ms>      等待回复的超时毫秒数（默认 180000，范围 5000-1200000）
  --stable <ms>       文本稳定多久视为生成完成（默认 1200）
  --debug             在 JSON 输出中附带 DOM 轮询快照
  --click-permission <always|allow|once|deny>   点击权限询问弹窗里的对应按钮（需配合 --yes）
  --yes               确认执行 --click-permission
  --relay <url>       中继地址（默认读取 extension/relay-defaults.json，回退 http://127.0.0.1:8765；或环境变量 GB_RELAY / GB_PORT）
  --token <token>     中继访问令牌（中继设置了 GB_TOKEN 时使用，或环境变量 GB_TOKEN）
  --submit            异步提交任务到 POST /tasks（加 --wait 或 --stream 等待完成）
  --task <taskId>     查询指定异步任务的状态与输出（GET /tasks/:id；加 --wait 或 --stream 等待完成）
  --followup <id>     向已有 workerId 发送追问任务（POST /workers/:id/followup）
  --wait              配合 --submit / --followup / --task 使用，事件回调等待任务完成并输出最终结果
  --stream            通过 GET /tasks/:id/stream 实时流式输出阶段、思考摘要与增量回复文本并等待完成
  --require-result-file  配合 --submit / --followup 强制要求在提示词中附带 resultFile JSON 合约
  --workers           列出已记录的 worker 列表（GET /workers）
  --worktrees         列出受管 git worktree 列表（GET /worktrees）
  --worker <id>       配合 --submit 指定 workerId
  --provider <name>   指定网页端提供方：gemini | chatgpt | claude | deepseek | kimi | grok
  --fallback <p1,p2>  指定自动故障转移备用提供方列表（逗号分隔，如 chatgpt,claude）
  --mode <mode>       指定交互模式：default | deep_research | canvas | web_search
  --model <name>      可选：在发送前自动切换网页端模型/模式（如 fast / thinking / pro / Neon / GPT-4o）
  --thinking-level <level>  可选：在发送前自动切换思考等级（如 low / medium / high / auto / 低 / 中 / 高）
  --file <path>       附加本地文件用于多模态分析（图片/PDF/音视频/代码，可重复指定）
  --repo <dir>        配合 --submit / --create-worktree 指定源 git 仓库目录
  --create-worktree   配合 --submit 与 --repo 自动创建受管 git worktree
  --worktree <path>   配合 --submit 指定工作目录 / git worktree 路径
  --project-dir <dir> 配合 --submit / --followup 指定外部 MCP（如 @webcodex）目标本地项目目录
  --connector <val>   配合 --submit / --followup 指定连接器：@webcodex | builtin | none（支持任意 @名称）
  --coding            配合 --submit / --followup 标记为本地代码/文件任务（自动应用 coding 作用域前缀与执行合约）
  --branch <name>     配合 --submit 指定 git 分支名
  --done-marker <str> 配合 --submit / --followup 指定完成标记（默认 <<TASK_DONE>>）
  --prefix <str>      配合 --submit / --followup 指定自定义提示词前缀（如 @workspace）
  --json              输出完整 JSON（含耗时等元数据）
  -h, --help          显示本帮助

退出码: 0 成功; 1 桥接返回错误; 2 参数/连接错误
`;

function fail(msg, code = 2) {
  process.stderr.write(msg + '\n');
  process.exit(code);
}

function resolveDirArg(raw) {
  const s = String(raw || '').trim();
  if (!s) fail('--project-dir 不能为空', 2);
  if (path.isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s)) return s;
  return path.resolve(s);
}

function parseFallbackList(raw, targetArr) {
  const parts = String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const p of parts) {
    if (!SUPPORTED_PROVIDERS.includes(p)) {
      fail('不支持的 --fallback 提供方: ' + p + '（可选: ' + SUPPORTED_PROVIDERS.join(', ') + '）', 2);
    }
    if (!targetArr.includes(p)) targetArr.push(p);
  }
}

function parseArgs(argv) {
  const opts = {
    newChat: false,
    newChatExplicit: undefined,
    newTab: false,
    autoAllow: true,
    timeout: undefined,
    stable: undefined,
    json: false,
    debug: false,
    probe: false,
    probeModels: false,
    status: false,
    cleanup: false,
    permission: null,
    yes: false,
    submit: false,
    task: null,
    followup: null,
    wait: false,
    stream: false,
    requireResultFile: false,
    workers: false,
    worktrees: false,
    worker: undefined,
    provider: undefined,
    fallbackProviders: [],
    mode: undefined,
    model: undefined,
    thinkingLevel: undefined,
    attachments: [],
    repo: undefined,
    createWorktree: false,
    worktree: undefined,
    projectDir: undefined,
    connector: undefined,
    codingTask: false,
    branch: undefined,
    doneMarker: undefined,
    prefix: undefined,
    relay: '',
    token: process.env.GB_TOKEN || '',
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail('参数 ' + a + ' 缺少取值');
      return argv[++i];
    };
    if (a === '--new-chat') { opts.newChat = true; opts.newChatExplicit = true; }
    else if (a === '--no-new-chat') { opts.newChat = false; opts.newChatExplicit = false; }
    else if (a === '--new-tab') opts.newTab = true;
    else if (a === '--no-auto-allow') opts.autoAllow = false;
    else if (a === '--probe') opts.probe = true;
    else if (a === '--probe-models') { opts.probe = true; opts.probeModels = true; }
    else if (a === '--status') opts.status = true;
    else if (a === '--cleanup') opts.cleanup = true;
    else if (a === '--click-permission') opts.permission = String(next()).toLowerCase();
    else if (a === '--yes') opts.yes = true;
    else if (a === '--submit') opts.submit = true;
    else if (a === '--task') opts.task = next();
    else if (a === '--followup') opts.followup = next();
    else if (a === '--wait') opts.wait = true;
    else if (a === '--stream') { opts.stream = true; opts.wait = true; }
    else if (a === '--require-result-file') opts.requireResultFile = true;
    else if (a === '--workers') opts.workers = true;
    else if (a === '--worktrees') opts.worktrees = true;
    else if (a === '--worker') opts.worker = next();
    else if (a === '--provider') {
      opts.provider = String(next()).trim().toLowerCase();
      if (!SUPPORTED_PROVIDERS.includes(opts.provider)) {
        fail('不支持的 --provider: ' + opts.provider + '（可选: ' + SUPPORTED_PROVIDERS.join(', ') + '）', 2);
      }
    } else if (a === '--fallback' || a === '--fallback-providers') {
      parseFallbackList(next(), opts.fallbackProviders);
    } else if (a === '--mode') {
      opts.mode = String(next()).trim().toLowerCase();
      if (!SUPPORTED_MODES.includes(opts.mode)) {
        fail('不支持的 --mode: ' + opts.mode + '（可选: ' + SUPPORTED_MODES.join(', ') + '）', 2);
      }
    } else if (a === '--model') opts.model = String(next()).trim();
    else if (a === '--thinking-level' || a === '--thinking') opts.thinkingLevel = String(next()).trim();
    else if (a === '--file' || a === '--attach') opts.attachments.push(next());
    else if (a === '--repo') opts.repo = path.resolve(next());
    else if (a === '--create-worktree') opts.createWorktree = true;
    else if (a === '--worktree') opts.worktree = next();
    else if (a === '--project-dir') opts.projectDir = resolveDirArg(next());
    else if (a === '--connector') opts.connector = String(next()).trim();
    else if (a === '--coding') opts.codingTask = true;
    else if (a === '--branch') opts.branch = next();
    else if (a === '--done-marker') opts.doneMarker = next();
    else if (a === '--prefix') opts.prefix = next();
    else if (a === '--json') opts.json = true;
    else if (a === '--debug') { opts.debug = true; opts.json = true; }
    else if (a === '--timeout') { opts.timeout = Number(next()); if (!Number.isFinite(opts.timeout)) fail('--timeout 需要数字'); }
    else if (a === '--stable') { opts.stable = Number(next()); if (!Number.isFinite(opts.stable)) fail('--stable 需要数字'); }
    else if (a === '--relay') opts.relay = next();
    else if (a === '--token') opts.token = next();
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    else if (a.startsWith('--')) fail('未知参数: ' + a + '\n\n' + HELP);
    else positional.push(a);
  }
  opts.relay = discoverRelayUrl({ explicitRelay: opts.relay });
  return { opts, positional };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function callRelay(opts, method, apiPath, body, timeoutMs) {
  const url = opts.relay.replace(/\/+$/, '') + apiPath;
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (opts.token) headers['x-bridge-token'] = opts.token;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 30000);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    const cause = (e && e.cause && e.cause.code) || (e && e.message) || String(e);
    fail('连接本地中继失败（' + url + '，' + cause + '）。请确认已运行 `npx gemini-bridge setup` 或 `node scripts/setup.mjs`，且中继端口与 --relay 一致。', 2);
  }
  clearTimeout(timer);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { fail('中继返回了非 JSON 响应（HTTP ' + res.status + '）: ' + text.slice(0, 300), 2); }
  return { status: res.status, data };
}

function printError(err) {
  const code = (err && err.code) || 'ERROR';
  const message = (err && err.message) || String(err);
  process.stderr.write('[' + code + '] ' + message + '\n');
  if (err && err.data && err.data.partialText) {
    process.stderr.write('\n--- 已收到的部分回复 ---\n' + err.data.partialText + '\n');
  }
}

async function streamTaskEvents(opts, taskId, abortSignal) {
  const url = opts.relay.replace(/\/+$/, '') + '/tasks/' + encodeURIComponent(taskId) + '/stream';
  const headers = { accept: 'text/event-stream' };
  if (opts.token) headers['x-bridge-token'] = opts.token;

  let lastPhase = '';
  let lastThought = '';
  let lastPartial = '';
  let wroteInlinePartial = false;

  try {
    const res = await fetch(url, { method: 'GET', headers, signal: abortSignal });
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || !ct.includes('text/event-stream') || !res.body) return;

    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      if (abortSignal.aborted) break;
      buf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
      let sep;
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const rawBlock = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        if (!rawBlock.trim()) continue;
        let evName = 'message';
        const dataLines = [];
        for (const line of rawBlock.split('\n')) {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) continue;
        let payload;
        try { payload = JSON.parse(dataLines.join('\n')); } catch (_) { continue; }
        if (evName === 'done') break;

        const p = (payload && typeof payload === 'object' && payload.progress && typeof payload.progress === 'object')
          ? payload.progress
          : payload;
        if (!p || typeof p !== 'object') continue;

        if (typeof p.phase === 'string' && p.phase && p.phase !== lastPhase) {
          if (wroteInlinePartial) { process.stderr.write('\n'); wroteInlinePartial = false; }
          process.stderr.write('[stream:' + p.phase + ']\n');
          lastPhase = p.phase;
        }
        if (typeof p.thoughtSummary === 'string' && p.thoughtSummary.trim() && p.thoughtSummary.trim() !== lastThought) {
          if (wroteInlinePartial) { process.stderr.write('\n'); wroteInlinePartial = false; }
          process.stderr.write('[thinking] ' + p.thoughtSummary.trim() + '\n');
          lastThought = p.thoughtSummary.trim();
        }
        if (typeof p.partialText === 'string' && p.partialText && p.partialText !== lastPartial) {
          if (lastPartial && p.partialText.startsWith(lastPartial)) {
            const delta = p.partialText.slice(lastPartial.length);
            if (delta) {
              process.stderr.write(delta);
              wroteInlinePartial = !delta.endsWith('\n');
            }
          } else {
            if (wroteInlinePartial) process.stderr.write('\n');
            process.stderr.write(p.partialText);
            wroteInlinePartial = !p.partialText.endsWith('\n');
          }
          lastPartial = p.partialText;
        }
      }
    }
  } catch (_) {
    // Ignore abort or stream disconnect; /wait delivers final status.
  } finally {
    if (wroteInlinePartial) process.stderr.write('\n');
  }
}

async function waitForTask(opts, taskId) {
  const waitMs = Math.min(1200000, Math.max(1000, Number(opts.timeout) || 600000));
  const apiPath = '/tasks/' + encodeURIComponent(taskId) + '/wait?timeoutMs=' + encodeURIComponent(String(waitMs));

  let streamCtrl = null;
  let streamPromise = null;
  if (opts.stream) {
    streamCtrl = new AbortController();
    streamPromise = streamTaskEvents(opts, taskId, streamCtrl.signal);
  }

  try {
    return await callRelay(opts, 'GET', apiPath, undefined, waitMs + 15000);
  } finally {
    if (streamCtrl) {
      // Allow trailing SSE frames a brief moment before aborting
      await new Promise((r) => setTimeout(r, 20));
      try { streamCtrl.abort(); } catch (_) { /* ignore */ }
      if (streamPromise) await streamPromise.catch(() => {});
    }
  }
}

function printTaskResult(t, timedOut = false) {
  process.stdout.write(
    'taskId: ' + t.taskId + '\n' +
    'workerId: ' + t.workerId + '\n' +
    'status: ' + t.status + (timedOut ? ' (timedOut)' : '') + '\n' +
    (t.provider ? 'provider: ' + t.provider + '\n' : '') +
    (t.mode ? 'mode: ' + t.mode + '\n' : '') +
    (t.model ? 'model: ' + t.model + '\n' : '') +
    (t.activeModel ? 'activeModel: ' + t.activeModel + '\n' : '') +
    (t.thinkingLevel ? 'thinkingLevel: ' + t.thinkingLevel + '\n' : '') +
    (t.activeThinkingLevel ? 'activeThinkingLevel: ' + t.activeThinkingLevel + '\n' : '') +
    (t.connector ? 'connector: ' + t.connector + '\n' : '') +
    (t.worktree ? 'worktree: ' + t.worktree + '\n' : '') +
    (t.projectDir ? 'projectDir: ' + t.projectDir + '\n' : '') +
    (t.branch ? 'branch: ' + t.branch + '\n' : '') +
    (t.geminiUrl ? 'geminiUrl: ' + t.geminiUrl + '\n' : '') +
    (t.resultFile ? 'resultFile: ' + t.resultFile + '\n' : '') +
    (t.doneMarker ? 'doneMarkerSeen: ' + String(!!t.doneMarkerSeen) + '\n' : '') +
    (Array.isArray(t.failoverHistory) && t.failoverHistory.length ? 'failovers: ' + t.failoverHistory.length + '\n' : '')
  );
  if (t.resultJson) {
    process.stdout.write('\n--- resultJson ---\n' + JSON.stringify(t.resultJson, null, 2) + '\n');
  }
  if (Array.isArray(t.artifacts) && t.artifacts.length) {
    process.stdout.write('\n--- artifacts (' + t.artifacts.length + ') ---\n' + JSON.stringify(t.artifacts, null, 2) + '\n');
  }
  if (Array.isArray(t.citations) && t.citations.length) {
    process.stdout.write('\n--- citations (' + t.citations.length + ') ---\n' + JSON.stringify(t.citations, null, 2) + '\n');
  }
  if (t.text) {
    process.stdout.write('\n--- text ---\n' + String(t.text) + '\n');
  }
  if (t.error) {
    process.stdout.write('\n--- error ---\n' + JSON.stringify(t.error, null, 2) + '\n');
  }
}

async function main() {
  const { opts, positional } = parseArgs(process.argv.slice(2));
  if (opts.help) { process.stdout.write(HELP); return; }

  if (opts.status) {
    const { data } = await callRelay(opts, 'GET', '/status', undefined, 15000);
    if (!data.ok) { printError(data.error); process.exit(1); }
    if (opts.json) { process.stdout.write(JSON.stringify(data.data, null, 2) + '\n'); return; }
    const s = data.data;
    const sessionCount = Array.isArray(s.extensionSessions) ? s.extensionSessions.length : (s.extensionConnected ? 1 : 0);
    process.stdout.write(
      '中继: ' + opts.relay + ' (v' + s.version + ')\n' +
      '扩展连接: ' + (s.extensionConnected ? '是（会话数: ' + sessionCount + '）' : '否') + '\n' +
      (s.extension && s.extension.hello ? '扩展版本: ' + s.extension.hello.version + '\n' : '') +
      (Array.isArray(s.supportedProviders) ? '支持提供方: ' + s.supportedProviders.join(', ') + '\n' : '') +
      '当前任务: ' + (s.current ? s.current.cmd + '（已运行 ' + (Date.now() - s.current.startedAt) + 'ms）' : '无') + '\n' +
      '排队任务: ' + s.queueLength + '\n' +
      '已完成提问: ' + s.asksCompleted + '\n' +
      '今日提问: ' + (s.dailyAsks ?? 0) + (s.dailyLimit > 0 ? ' / ' + s.dailyLimit + '（剩余 ' + s.dailyRemaining + '）' : '（无上限）') + '\n' +
      '提问间隔: 最小 ' + s.minIntervalMs + 'ms + 随机 0..' + s.jitterMs + 'ms\n'
    );
    return;
  }

  if (opts.probe) {
    const pb = { newTab: opts.newTab, probeModelMenu: opts.probeModels };
    if (opts.provider) pb.provider = opts.provider;
    const { data } = await callRelay(opts, 'POST', '/probe', pb, 70000);
    if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); if (!data.ok) process.exit(1); return; }
    if (!data.ok) { printError(data.error); process.exit(1); }
    process.stdout.write(JSON.stringify(data.data, null, 2) + '\n');
    return;
  }

  if (opts.cleanup) {
    const { data } = await callRelay(opts, 'POST', '/cleanup', {}, 30000);
    if (!data.ok) { printError(data.error); process.exit(1); }
    process.stdout.write('已关闭扩展新开的标签页: ' + (data.data.closed || 0) + ' 个\n');
    return;
  }

  if (opts.permission) {
    if (!['always', 'allow', 'once', 'deny'].includes(opts.permission)) fail('--click-permission 只接受 always / allow / once / deny', 2);
    if (!opts.yes) fail('未加 --yes，本次不会点击任何按钮。先用 --probe 确认 permissionPrompt，再决定是否加 --yes 点击 ' + opts.permission + '。', 2);
    const { data } = await callRelay(opts, 'POST', '/permission', { option: opts.permission, confirm: true }, 40000);
    if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); if (!data.ok) process.exit(1); return; }
    if (!data.ok) { printError(data.error); process.exit(1); }
    process.stdout.write('已点击权限按钮：' + data.data.label + (data.data.dismissed ? '（弹窗已消失）' : '（弹窗状态待确认）') + '\n');
    return;
  }

  if (opts.workers) {
    const { data } = await callRelay(opts, 'GET', '/workers', undefined, 15000);
    if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); if (!data.ok) process.exit(1); return; }
    if (!data.ok) { printError(data.error); process.exit(1); }
    const workers = (data.data && Array.isArray(data.data.workers)) ? data.data.workers : [];
    if (workers.length === 0) {
      process.stdout.write('暂无 worker\n');
      return;
    }
    for (const w of workers) {
      process.stdout.write(
        w.workerId +
        (w.provider ? '  provider=' + w.provider : '') +
        (w.connector ? '  connector=' + w.connector : '') +
        (w.branch ? '  branch=' + w.branch : '') +
        (w.worktree ? '  worktree=' + w.worktree : '') +
        (w.projectDir ? '  projectDir=' + w.projectDir : '') +
        (w.lastTaskId ? '  lastTask=' + w.lastTaskId : '') +
        (w.geminiUrl ? '  url=' + w.geminiUrl : '') +
        '\n'
      );
    }
    return;
  }

  if (opts.worktrees) {
    const { data } = await callRelay(opts, 'GET', '/worktrees', undefined, 15000);
    if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); if (!data.ok) process.exit(1); return; }
    if (!data.ok) { printError(data.error); process.exit(1); }
    const list = (data.data && Array.isArray(data.data.worktrees))
      ? data.data.worktrees
      : (Array.isArray(data.data) ? data.data : []);
    if (list.length === 0) {
      process.stdout.write('暂无 worktree\n');
      return;
    }
    for (const wt of list) {
      const id = wt.id || wt.worktreeId || wt.workerId || '-';
      const wtPath = wt.worktree || wt.path || '';
      process.stdout.write(
        id +
        (wt.branch ? '  branch=' + wt.branch : '') +
        (wtPath ? '  worktree=' + wtPath : '') +
        (wt.repo ? '  repo=' + wt.repo : '') +
        (wt.status ? '  status=' + wt.status : '') +
        '\n'
      );
    }
    return;
  }

  if (opts.task) {
    const { data } = opts.wait
      ? await waitForTask(opts, opts.task)
      : await callRelay(opts, 'GET', '/tasks/' + encodeURIComponent(opts.task), undefined, 15000);
    if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); if (!data.ok) process.exit(1); return; }
    if (!data.ok) { printError(data.error); process.exit(1); }
    printTaskResult(data.data, !!data.timedOut);
    return;
  }

  let prompt = positional.join(' ');
  if (!prompt.trim()) {
    if (!process.stdin.isTTY) prompt = (await readStdin()).trim();
  }
  if (!prompt.trim()) { process.stderr.write(HELP); process.exit(2); }

  if (opts.followup) {
    const body = { prompt, autoAllow: opts.autoAllow };
    if (opts.mode !== undefined) body.mode = opts.mode;
    if (opts.fallbackProviders.length) body.fallbackProviders = opts.fallbackProviders;
    if (opts.model !== undefined) body.model = opts.model;
    if (opts.thinkingLevel !== undefined) body.thinkingLevel = opts.thinkingLevel;
    if (opts.attachments.length) body.attachments = opts.attachments;
    if (opts.timeout !== undefined) body.timeoutMs = opts.timeout;
    if (opts.stable !== undefined) body.stableMs = opts.stable;
    if (opts.doneMarker !== undefined) body.doneMarker = opts.doneMarker;
    if (opts.prefix !== undefined) body.promptPrefix = opts.prefix;
    if (opts.connector !== undefined) body.connector = opts.connector;
    if (opts.projectDir !== undefined) body.projectDir = opts.projectDir;
    if (opts.codingTask) body.codingTask = true;
    if (opts.requireResultFile) body.requireResultFile = true;
    const { data } = await callRelay(opts, 'POST', '/workers/' + encodeURIComponent(opts.followup) + '/followup', body, 30000);
    if (!data.ok) {
      if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); process.exit(1); }
      printError(data.error);
      process.exit(1);
    }
    if (opts.wait) {
      const waited = await waitForTask(opts, data.data.taskId);
      if (opts.json) { process.stdout.write(JSON.stringify(waited.data, null, 2) + '\n'); if (!waited.data.ok) process.exit(1); return; }
      if (!waited.data.ok) { printError(waited.data.error); process.exit(1); }
      printTaskResult(waited.data.data, !!waited.data.timedOut);
      return;
    }
    if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); return; }
    const d = data.data;
    process.stdout.write(
      'taskId: ' + d.taskId + '\n' +
      'workerId: ' + d.workerId + '\n' +
      'status: ' + d.status + '\n' +
      (d.worktree ? 'worktree: ' + d.worktree + '\n' : '') +
      (d.branch ? 'branch: ' + d.branch + '\n' : '') +
      (d.resultFile ? 'resultFile: ' + d.resultFile + '\n' : '')
    );
    return;
  }

  if (opts.submit) {
    const body = { prompt, autoAllow: opts.autoAllow };
    if (opts.worker !== undefined) body.workerId = opts.worker;
    if (opts.provider !== undefined) body.provider = opts.provider;
    if (opts.fallbackProviders.length) body.fallbackProviders = opts.fallbackProviders;
    if (opts.mode !== undefined) body.mode = opts.mode;
    if (opts.model !== undefined) body.model = opts.model;
    if (opts.thinkingLevel !== undefined) body.thinkingLevel = opts.thinkingLevel;
    if (opts.attachments.length) body.attachments = opts.attachments;
    if (opts.repo !== undefined) body.repo = opts.repo;
    if (opts.createWorktree) body.createWorktree = true;
    if (opts.worktree !== undefined) body.worktree = opts.worktree;
    if (opts.projectDir !== undefined) body.projectDir = opts.projectDir;
    if (opts.connector !== undefined) body.connector = opts.connector;
    if (opts.codingTask) body.codingTask = true;
    if (opts.branch !== undefined) body.branch = opts.branch;
    if (opts.doneMarker !== undefined) body.doneMarker = opts.doneMarker;
    if (opts.prefix !== undefined) body.promptPrefix = opts.prefix;
    if (opts.newChatExplicit !== undefined) body.newChat = opts.newChatExplicit;
    if (opts.timeout !== undefined) body.timeoutMs = opts.timeout;
    if (opts.stable !== undefined) body.stableMs = opts.stable;
    if (opts.requireResultFile) body.requireResultFile = true;
    const { data } = await callRelay(opts, 'POST', '/tasks', body, 30000);
    if (!data.ok) {
      if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); process.exit(1); }
      printError(data.error);
      process.exit(1);
    }
    if (opts.wait) {
      const waited = await waitForTask(opts, data.data.taskId);
      if (opts.json) { process.stdout.write(JSON.stringify(waited.data, null, 2) + '\n'); if (!waited.data.ok) process.exit(1); return; }
      if (!waited.data.ok) { printError(waited.data.error); process.exit(1); }
      printTaskResult(waited.data.data, !!waited.data.timedOut);
      return;
    }
    if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); return; }
    const d = data.data;
    process.stdout.write(
      'taskId: ' + d.taskId + '\n' +
      'workerId: ' + d.workerId + '\n' +
      'status: ' + d.status + '\n' +
      (d.worktree ? 'worktree: ' + d.worktree + '\n' : '') +
      (d.branch ? 'branch: ' + d.branch + '\n' : '') +
      (d.resultFile ? 'resultFile: ' + d.resultFile + '\n' : '')
    );
    return;
  }

  // Direct ask with --stream routes via POST /tasks + /tasks/:id/stream so live progress streams cleanly.
  if (opts.stream) {
    const body = { prompt, newChat: opts.newChat, autoAllow: opts.autoAllow, doneMarker: opts.doneMarker ?? '' };
    if (opts.provider !== undefined) body.provider = opts.provider;
    if (opts.fallbackProviders.length) body.fallbackProviders = opts.fallbackProviders;
    if (opts.mode !== undefined) body.mode = opts.mode;
    if (opts.model !== undefined) body.model = opts.model;
    if (opts.thinkingLevel !== undefined) body.thinkingLevel = opts.thinkingLevel;
    if (opts.attachments.length) body.attachments = opts.attachments;
    if (opts.timeout !== undefined) body.timeoutMs = opts.timeout;
    if (opts.stable !== undefined) body.stableMs = opts.stable;
    const { data } = await callRelay(opts, 'POST', '/tasks', body, 30000);
    if (!data.ok) {
      if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); process.exit(1); }
      printError(data.error);
      process.exit(1);
    }
    const waited = await waitForTask(opts, data.data.taskId);
    if (opts.json) { process.stdout.write(JSON.stringify(waited.data, null, 2) + '\n'); if (!waited.data.ok) process.exit(1); return; }
    if (!waited.data.ok) { printError(waited.data.error); process.exit(1); }
    process.stdout.write(String((waited.data.data && waited.data.data.text) || '') + '\n');
    return;
  }

  const body = { prompt, newChat: opts.newChat, newTab: opts.newTab, debug: opts.debug, autoAllow: opts.autoAllow };
  if (opts.provider !== undefined) body.provider = opts.provider;
  if (opts.fallbackProviders.length) body.fallbackProviders = opts.fallbackProviders;
  if (opts.mode !== undefined) body.mode = opts.mode;
  if (opts.model !== undefined) body.model = opts.model;
  if (opts.thinkingLevel !== undefined) body.thinkingLevel = opts.thinkingLevel;
  if (opts.attachments.length) body.attachments = opts.attachments;
  if (opts.timeout !== undefined) body.timeoutMs = opts.timeout;
  if (opts.stable !== undefined) body.stableMs = opts.stable;
  const waitMs = (Number(opts.timeout) || 180000) + 60000 + 30000;
  const { data } = await callRelay(opts, 'POST', '/ask', body, waitMs);
  if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); if (!data.ok) process.exit(1); return; }
  if (!data.ok) { printError(data.error); process.exit(1); }
  process.stdout.write(String(data.data.text) + '\n');
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(__filename);
  } catch (_) {
    return path.resolve(process.argv[1]) === __filename;
  }
})();
if (isDirectRun) {
  main().catch((e) => { fail('未预期的错误: ' + String((e && e.stack) || e), 1); });
}
