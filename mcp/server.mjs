#!/usr/bin/env node
// Gemini Bridge - Zero-dependency stdio MCP server (JSON-RPC 2.0, newline-delimited JSON).
// Exposes async Web AI Worker tools backed by the local Gemini Bridge HTTP relay.
// Diagnostics go ONLY to stderr so stdout remains pure JSON-RPC 2.0.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const RELAY_ENTRY = path.join(ROOT_DIR, 'relay', 'server.mjs');
const RELAY_DEFAULTS_PATH = path.join(ROOT_DIR, 'extension', 'relay-defaults.json');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'gemini-bridge-worker',
  version: '0.5.2',
};
const DEFAULT_WAIT_TIMEOUT_MS = 600000;
const SUPPORTED_PROVIDERS = ['gemini', 'chatgpt', 'claude', 'deepseek', 'kimi', 'grok'];
const SUPPORTED_MODES = ['default', 'deep_research', 'canvas', 'web_search'];

function resolveRelayUrl(env = process.env, defaultsPath = RELAY_DEFAULTS_PATH) {
  if (env.GB_RELAY && String(env.GB_RELAY).trim()) {
    return String(env.GB_RELAY).trim().replace(/\/+$/, '');
  }
  if (env.GB_PORT !== undefined && String(env.GB_PORT).trim() !== '') {
    return ('http://127.0.0.1:' + String(env.GB_PORT).trim()).replace(/\/+$/, '');
  }
  try {
    if (fs.existsSync(defaultsPath)) {
      const parsed = JSON.parse(fs.readFileSync(defaultsPath, 'utf8'));
      const rawUrl = parsed && typeof parsed.relayUrl === 'string' ? parsed.relayUrl.trim() : '';
      if (rawUrl) {
        const u = new URL(rawUrl);
        if (u.protocol === 'ws:' || u.protocol === 'wss:') {
          const httpProto = u.protocol === 'wss:' ? 'https:' : 'http:';
          return `${httpProto}//${u.host}`.replace(/\/+$/, '');
        }
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          return u.origin.replace(/\/+$/, '');
        }
      }
    }
  } catch (_) {
    // Fall back to default localhost port
  }
  return 'http://127.0.0.1:8765';
}

const RELAY_URL = resolveRelayUrl();
const RELAY_TOKEN = process.env.GB_TOKEN || '';
const DEFAULT_PROMPT_PREFIX = String(process.env.GB_PROMPT_PREFIX || '').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function logErr(msg) {
  process.stderr.write('[gemini-bridge-mcp] ' + msg + '\n');
}

function sendJsonRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendJsonRpc({ jsonrpc: '2.0', id, error: err });
}

function parseLoopbackRelayPort(relayUrl) {
  try {
    const u = new URL(relayUrl);
    if (u.protocol !== 'http:') return null;
    const host = u.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      return null;
    }
    const port = u.port ? Number(u.port) : 80;
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch (_) {
    return null;
  }
}

function isConnRefusedError(err) {
  if (!err) return false;
  if (err.code === 'ECONNREFUSED') return true;
  const cause = err.cause;
  if (cause) {
    if (cause.code === 'ECONNREFUSED') return true;
    if (Array.isArray(cause.errors) && cause.errors.some((sub) => sub && sub.code === 'ECONNREFUSED')) {
      return true;
    }
    if (typeof cause.message === 'string' && cause.message.includes('ECONNREFUSED')) return true;
  }
  if (typeof err.message === 'string' && err.message.includes('ECONNREFUSED')) return true;
  return false;
}

let inFlightAutostart = null;

async function ensureLocalRelayRunning(port) {
  if (inFlightAutostart) return inFlightAutostart;
  inFlightAutostart = (async () => {
    if (!fs.existsSync(RELAY_ENTRY)) return false;
    logErr('Local relay offline on port ' + port + '; lazy-starting ' + RELAY_ENTRY + '...');
    const env = { ...process.env, GB_PORT: String(port) };
    if (RELAY_TOKEN) env.GB_TOKEN = RELAY_TOKEN;
    if (DEFAULT_PROMPT_PREFIX) env.GB_PROMPT_PREFIX = DEFAULT_PROMPT_PREFIX;
    try {
      const child = spawn(process.execPath, [RELAY_ENTRY], {
        cwd: ROOT_DIR,
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } catch (spawnErr) {
      logErr('Failed to spawn local relay: ' + ((spawnErr && spawnErr.message) || String(spawnErr)));
      return false;
    }

    const deadline = Date.now() + 4000;
    const headers = RELAY_TOKEN ? { 'x-bridge-token': RELAY_TOKEN } : {};
    while (Date.now() < deadline) {
      await sleep(150);
      try {
        const res = await fetch(RELAY_URL + '/status', {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(800),
        });
        if (res.ok) {
          logErr('Local relay autostarted and ready at ' + RELAY_URL);
          return true;
        }
      } catch (_) {
        // still booting
      }
    }
    return false;
  })().finally(() => {
    inFlightAutostart = null;
  });
  return inFlightAutostart;
}

async function callRelay(method, apiPath, body, timeoutMs = 30000, allowAutostart = true) {
  const url = RELAY_URL + apiPath;
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (RELAY_TOKEN) headers['x-bridge-token'] = RELAY_TOKEN;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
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
    if (allowAutostart && process.env.GB_NO_AUTOSTART !== '1' && isConnRefusedError(e)) {
      const loopbackPort = parseLoopbackRelayPort(RELAY_URL);
      if (loopbackPort !== null) {
        const started = await ensureLocalRelayRunning(loopbackPort);
        if (started) {
          return callRelay(method, apiPath, body, timeoutMs, false);
        }
      }
    }
    const cause = (e && e.cause && e.cause.code) || (e && e.message) || String(e);
    throw new Error('Failed to connect to local relay at ' + url + ' (' + cause + '). Ensure relay/server.mjs is running.');
  }
  clearTimeout(timer);

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error('Relay returned non-JSON response (HTTP ' + res.status + '): ' + text.slice(0, 300));
  }
  return { status: res.status, data };
}

function sanitizeIdPart(raw) {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function resolveDirInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return undefined;
  if (path.isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s)) return s;
  return path.resolve(s);
}

async function createGitWorktree({ repo, workerId, worktree, branch }) {
  const repoPath = path.resolve(repo);
  const idPart = sanitizeIdPart(workerId) || crypto.randomBytes(4).toString('hex');
  const finalBranch = branch ? String(branch).trim() : ('gb-worker-' + idPart);
  const finalWorktree = worktree
    ? path.resolve(worktree)
    : path.resolve(repoPath + '-worktrees', idPart);

  fs.mkdirSync(path.dirname(finalWorktree), { recursive: true });

  const args = ['-C', repoPath, 'worktree', 'add', '-b', finalBranch, finalWorktree];
  logErr('Running: git ' + args.join(' '));
  try {
    await execFileAsync('git', args, { windowsHide: true });
  } catch (e) {
    const stderr = (e && e.stderr ? String(e.stderr).trim() : '') || (e && e.message) || String(e);
    throw new Error('git worktree add failed: ' + stderr);
  }

  return {
    worktree: finalWorktree,
    branch: finalBranch,
    generatedWorkerId: workerId || ('w-' + idPart),
  };
}

function clampWaitTimeoutMs(raw, fallback = DEFAULT_WAIT_TIMEOUT_MS) {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
  return Math.min(1200000, Math.max(1000, Math.round(n)));
}

async function waitForTaskWithProgress(taskId, timeoutMs, requestParams) {
  const waitMs = clampWaitTimeoutMs(timeoutMs, DEFAULT_WAIT_TIMEOUT_MS);
  const progressToken = (requestParams && requestParams._meta && requestParams._meta.progressToken !== undefined)
    ? requestParams._meta.progressToken
    : undefined;

  let heartbeatTimer = null;
  let pollTimer = null;
  let earlyPollTimer = null;
  let streamCtrl = null;
  let finished = false;
  let progressSeq = 0;
  let heartbeatTick = 0;
  let sawRealProgress = false;
  let lastProgressSig = '';

  const emitRealProgress = (rawPayload) => {
    if (finished || progressToken === undefined || !rawPayload || typeof rawPayload !== 'object') return;
    const p = (rawPayload.progress && typeof rawPayload.progress === 'object')
      ? rawPayload.progress
      : rawPayload;
    const hasField = (
      typeof p.phase === 'string' ||
      typeof p.textLen === 'number' ||
      typeof p.thoughtSummary === 'string' ||
      typeof p.partialText === 'string'
    );
    if (!hasField) return;

    const phase = (typeof p.phase === 'string' && p.phase.trim()) ? p.phase.trim() : 'generating';
    const partialRaw = typeof p.partialText === 'string' ? p.partialText : '';
    const textLen = (typeof p.textLen === 'number' && Number.isFinite(p.textLen))
      ? p.textLen
      : partialRaw.length;
    const thought = typeof p.thoughtSummary === 'string' ? p.thoughtSummary.trim().slice(0, 240) : '';
    const partialTail = partialRaw ? partialRaw.slice(-300) : '';

    const sig = JSON.stringify([phase, textLen, thought, partialTail]);
    if (sig === lastProgressSig) return;
    lastProgressSig = sig;
    sawRealProgress = true;
    progressSeq += 1;

    const parts = ['[' + phase + '] task ' + taskId + ' (textLen=' + textLen + ')'];
    if (thought) parts.push('thought: ' + thought);
    if (partialTail) parts.push('partial: ' + partialTail.replace(/\s+/g, ' ').trim());

    const params = {
      progressToken,
      progress: progressSeq,
      message: parts.join(' | '),
      phase,
      textLen,
    };
    if (thought) params.thoughtSummary = thought;
    if (partialTail) params.partialText = partialTail;

    try {
      sendJsonRpc({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params,
      });
    } catch (_) { /* ignore */ }
  };

  if (progressToken !== undefined) {
    // 1) Subscribe to real-time SSE /tasks/:id/stream for instant sub-second progress frames.
    streamCtrl = new AbortController();
    (async () => {
      try {
        const headers = { accept: 'text/event-stream' };
        if (RELAY_TOKEN) headers['x-bridge-token'] = RELAY_TOKEN;
        const res = await fetch(RELAY_URL + '/tasks/' + encodeURIComponent(taskId) + '/stream', {
          method: 'GET',
          headers,
          signal: streamCtrl.signal,
        });
        const ct = String(res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok || !ct.includes('text/event-stream') || !res.body) return;

        const decoder = new TextDecoder();
        let sseBuf = '';
        for await (const chunk of res.body) {
          if (finished) break;
          sseBuf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
          let sepIdx;
          while ((sepIdx = sseBuf.indexOf('\n\n')) !== -1) {
            const rawEvent = sseBuf.slice(0, sepIdx);
            sseBuf = sseBuf.slice(sepIdx + 2);
            if (!rawEvent.trim()) continue;
            let eventName = 'message';
            const dataLines = [];
            for (const line of rawEvent.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (!dataLines.length) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n'));
              if (eventName === 'progress' || eventName === 'message') {
                emitRealProgress(parsed);
              } else if (eventName === 'done' && parsed && parsed.progress) {
                emitRealProgress(parsed.progress);
              }
            } catch (_) { /* ignore malformed SSE data */ }
          }
        }
      } catch (_) {
        // Stream closed or unsupported; polling fallback covers it.
      }
    })();

    // 2) Poll GET /tasks/:id every ~2s alongside /wait as a reliable fallback.
    const pollOnce = async () => {
      if (finished) return;
      try {
        const { data } = await callRelay('GET', '/tasks/' + encodeURIComponent(taskId), undefined, 5000, false);
        if (data && data.ok && data.data && data.data.progress) {
          emitRealProgress(data.data.progress);
        }
      } catch (_) { /* ignore */ }
    };
    earlyPollTimer = setTimeout(pollOnce, 300);
    if (earlyPollTimer.unref) earlyPollTimer.unref();
    pollTimer = setInterval(pollOnce, 2000);
    if (pollTimer.unref) pollTimer.unref();

    // 3) 15s elapsed heartbeat fallback when no DOM progress frame has arrived yet.
    heartbeatTimer = setInterval(() => {
      if (finished || sawRealProgress) return;
      heartbeatTick += 1;
      progressSeq += 1;
      try {
        sendJsonRpc({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken,
            progress: progressSeq,
            message: 'Waiting for worker task ' + taskId + ' (' + (heartbeatTick * 15) + 's elapsed)...',
          },
        });
      } catch (_) { /* ignore */ }
    }, 15000);
    if (heartbeatTimer.unref) heartbeatTimer.unref();
  }

  try {
    const apiPath = '/tasks/' + encodeURIComponent(taskId) + '/wait?timeoutMs=' + encodeURIComponent(String(waitMs));
    const { data } = await callRelay('GET', apiPath, undefined, waitMs + 15000);
    // Give any in-flight SSE frame a micro-turn to flush before tearing down stream.
    if (progressToken !== undefined && !sawRealProgress) {
      await sleep(15);
    }
    return data;
  } finally {
    finished = true;
    if (earlyPollTimer) clearTimeout(earlyPollTimer);
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (streamCtrl) {
      try { streamCtrl.abort(); } catch (_) { /* ignore */ }
    }
  }
}

const TOOLS = [
  {
    name: 'gemini_worker_submit',
    description:
      'Submit a coding, research, or multimodal task to a web AI worker (Gemini, ChatGPT, Claude, DeepSeek, Kimi, or Grok) via the local Gemini Bridge relay. By default (wait: true) it awaits completion via event-driven relay callback and returns the finished result in ONE call (no polling needed). Pass wait: false to return immediately with a queued receipt for batching multiple tasks. Optionally creates an isolated git worktree and branch before submitting.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Task instructions for the web AI worker.',
        },
        workerId: {
          type: 'string',
          description: 'Optional existing or custom worker ID. Omit to create a new worker.',
        },
        provider: {
          type: 'string',
          enum: SUPPORTED_PROVIDERS,
          description: 'Web AI provider to use: "gemini" (default), "chatgpt", "claude", "deepseek", "kimi", or "grok".',
        },
        fallbackProviders: {
          type: 'array',
          items: {
            type: 'string',
            enum: SUPPORTED_PROVIDERS,
          },
          description: 'Optional ordered fallback providers to automatically fail over to on rate limit, cap, auth expiry, CAPTCHA, or missing tab.',
        },
        mode: {
          type: 'string',
          enum: SUPPORTED_MODES,
          description: 'Optional web UI mode toggle before sending: "default", "deep_research", "canvas", or "web_search".',
        },
        model: {
          type: 'string',
          description: 'Optional web model/mode to select before sending (e.g. "fast", "thinking", "pro", "Neon", "GPT-4o"). Omit to keep whatever model is currently active in the browser tab.',
        },
        thinkingLevel: {
          type: 'string',
          description: 'Optional thinking / reasoning effort level to select in the web UI (e.g. "low", "medium", "high", "auto", "off", "低", "中", "高"). Automatically opens the model picker thinking-level submenu (such as Gemini Neon "思考等级") when available.',
        },
        attachments: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional array of local file paths (images, PDFs, audio, video, code, etc.) to upload to the web chat.',
        },
        repo: {
          type: 'string',
          description: 'Path to the source git repository (used when createWorktree is true).',
        },
        worktree: {
          type: 'string',
          description: 'Target working directory / git worktree path for the worker.',
        },
        branch: {
          type: 'string',
          description: 'Git branch name for the worker (auto-generated as gb-worker-<id> when createWorktree is true and omitted).',
        },
        createWorktree: {
          type: 'boolean',
          description: 'If true and repo is provided, creates a managed git worktree and branch before submitting.',
        },
        connector: {
          type: 'string',
          description: 'Optional Web-to-Local MCP connector for this task/worker: "@webcodex" (or any external @handle like "webcodex" / "@filesystem"), "builtin" (Gemini Bridge Built-in Workspace MCP), or "none" (pure web chat). Persisted on the worker for follow-ups.',
        },
        projectDir: {
          type: 'string',
          description: 'Optional local project directory path for coding tasks using an external Web-to-Local MCP connector (such as "@webcodex") without a git worktree. Persisted on the worker for follow-ups.',
        },
        codingTask: {
          type: 'boolean',
          description: 'Optional: mark this task as a local coding/workspace task even without worktree or projectDir (applies coding-scoped connector prefix and workspace execution contract).',
        },
        readOnly: {
          type: 'boolean',
          description: 'Optional: run this task in strict read-only inspection mode (no file edits, writes, deletions, or mutating commands). Cannot be combined with createWorktree: true. Persisted on the worker for follow-ups.',
        },
        newChat: {
          type: 'boolean',
          description: 'Whether to start a new web chat. Defaults to true for new workers and false for existing workers.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Max wait time in milliseconds for the worker response (default 600000, range 5000-1200000).',
        },
        doneMarker: {
          type: 'string',
          description: 'Completion sentinel string expected at the end of the worker reply (default <<TASK_DONE>>).',
        },
        promptPrefix: {
          type: 'string',
          description: 'Optional prefix prepended to the wrapped prompt (e.g. "@workspace" or your custom MCP connector mention). Overrides GB_PROMPT_PREFIX when set; pass "" to disable.',
        },
        wait: {
          type: 'boolean',
          description: 'Wait for task completion via event-driven relay callback and return the finished task in one call (default true). Set to false to return immediately with a queued receipt for batching.',
        },
        requireResultFile: {
          type: 'boolean',
          description: 'If true, include the [Worker Execution Contract] and resultFile JSON instruction in the prompt even without a worktree (default false; automatically included when worktree/createWorktree is set).',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_worker_wait',
    description:
      'Wait for a queued or running worker task to reach a terminal status (done, failed, blocked, cancelled) via the relay event-driven callback (zero polling) and return the final task payload immediately upon completion.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'The taskId returned by gemini_worker_submit or gemini_worker_followup.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Max wait time in milliseconds (default 600000, range 1000-1200000).',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_worker_status',
    description:
      'Check the current status, live progress, output text, resultJson, readOnly flag, geminiUrl, and metadata of an async worker task without blocking.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'The taskId returned by gemini_worker_submit or gemini_worker_followup.',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_worker_followup',
    description:
      'Send a follow-up prompt to an existing web AI worker, reusing its saved chat URL, worktree, and branch. By default (wait: true) it awaits completion via event-driven relay callback and returns the finished result in ONE call. Pass wait: false to return immediately with a queued receipt.',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: {
          type: 'string',
          description: 'The workerId to follow up with.',
        },
        prompt: {
          type: 'string',
          description: 'Follow-up instructions or revision request.',
        },
        mode: {
          type: 'string',
          enum: SUPPORTED_MODES,
          description: 'Optional web UI mode override for this follow-up ("default", "deep_research", "canvas", "web_search").',
        },
        model: {
          type: 'string',
          description: 'Optional model/mode override for this follow-up (e.g. "fast", "thinking", "pro", "Neon").',
        },
        thinkingLevel: {
          type: 'string',
          description: 'Optional thinking / reasoning effort level override for this follow-up (e.g. "low", "medium", "high", "低", "中", "高"). Inherits the worker thinkingLevel when omitted.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Optional timeout in milliseconds for this follow-up task.',
        },
        attachments: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional array of local file paths to upload with this follow-up prompt.',
        },
        connector: {
          type: 'string',
          description: 'Optional Web-to-Local MCP connector override for this follow-up ("@webcodex", "builtin", or "none"). Omit to automatically reuse the worker\'s bound connector.',
        },
        projectDir: {
          type: 'string',
          description: 'Optional local project directory override for this follow-up. Omit to automatically reuse the worker\'s bound projectDir.',
        },
        codingTask: {
          type: 'boolean',
          description: 'Optional: mark or override whether this follow-up is a local coding/workspace task.',
        },
        readOnly: {
          type: 'boolean',
          description: 'Optional: override strict read-only inspection mode for this follow-up. Omit to inherit the worker\'s saved readOnly setting.',
        },
        promptPrefix: {
          type: 'string',
          description: 'Optional prefix prepended to the follow-up prompt (e.g. "@workspace" or your custom MCP connector mention). Overrides GB_PROMPT_PREFIX when set; pass "" to disable.',
        },
        wait: {
          type: 'boolean',
          description: 'Wait for follow-up completion via event-driven relay callback and return the finished task in one call (default true). Set to false to return immediately with a queued receipt.',
        },
        requireResultFile: {
          type: 'boolean',
          description: 'Optional: force including the [Worker Execution Contract] and resultFile JSON instruction even if the worker has no worktree.',
        },
      },
      required: ['workerId', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_worker_list',
    description:
      'List known Gemini Bridge workers and recent async tasks from the local relay.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Optional maximum number of recent tasks to return.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_worker_cancel',
    description:
      'Cancel a queued worker task before it starts running.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'The taskId of the queued task to cancel.',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
];

function toolResult(payload, isError = false) {
  const res = {
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      },
    ],
  };
  if (isError) res.isError = true;
  return res;
}

async function handleToolCall(name, rawArgs, requestParams = {}) {
  const args = (rawArgs && typeof rawArgs === 'object') ? rawArgs : {};

  if (name === 'gemini_worker_submit') {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) {
      return toolResult({ ok: false, error: { code: 'INVALID_ARGS', message: 'prompt is required and must be a non-empty string' } }, true);
    }

    let workerId = args.workerId ? String(args.workerId).trim() : undefined;
    let worktree = args.worktree ? String(args.worktree).trim() : undefined;
    let branch = args.branch ? String(args.branch).trim() : undefined;
    const repo = args.repo ? path.resolve(String(args.repo).trim()) : undefined;

    if (args.readOnly === true && args.createWorktree === true) {
      return toolResult({ ok: false, error: { code: 'READ_ONLY_CONFLICT', message: 'readOnly: true cannot be combined with createWorktree: true (creating a git worktree writes to .git and disk)' } }, true);
    }

    if (args.createWorktree === true) {
      if (!repo) {
        return toolResult({ ok: false, error: { code: 'INVALID_ARGS', message: 'repo is required when createWorktree is true' } }, true);
      }
      // If an explicit custom worktree path is passed, materialize it here; otherwise let
      // the relay worktree manager create and track it via POST /tasks { repo, createWorktree: true }.
      if (worktree) {
        const wt = await createGitWorktree({
          repo,
          workerId,
          worktree,
          branch,
        });
        worktree = wt.worktree;
        branch = wt.branch;
        if (!workerId) workerId = wt.generatedWorkerId;
      }
    }

    const body = { prompt };
    if (workerId !== undefined) body.workerId = workerId;
    if (typeof args.provider === 'string' && args.provider.trim()) body.provider = args.provider.trim().toLowerCase();
    if (Array.isArray(args.fallbackProviders) && args.fallbackProviders.length) {
      body.fallbackProviders = args.fallbackProviders
        .map((p) => String(p || '').trim().toLowerCase())
        .filter(Boolean);
    }
    if (typeof args.mode === 'string' && args.mode.trim()) body.mode = args.mode.trim().toLowerCase();
    if (typeof args.model === 'string' && args.model.trim()) body.model = args.model.trim();
    if (typeof args.thinkingLevel === 'string' && args.thinkingLevel.trim()) body.thinkingLevel = args.thinkingLevel.trim();
    if (Array.isArray(args.attachments) && args.attachments.length) body.attachments = args.attachments;
    if (repo !== undefined) body.repo = repo;
    if (args.createWorktree === true && !worktree) body.createWorktree = true;
    if (worktree !== undefined) body.worktree = worktree;
    if (branch !== undefined) body.branch = branch;
    if (typeof args.connector === 'string' && args.connector.trim()) body.connector = args.connector.trim();
    if (typeof args.projectDir === 'string' && args.projectDir.trim()) {
      const resolvedProj = resolveDirInput(args.projectDir);
      if (resolvedProj !== undefined) body.projectDir = resolvedProj;
    }
    if (typeof args.codingTask === 'boolean') body.codingTask = args.codingTask;
    if (typeof args.readOnly === 'boolean') body.readOnly = args.readOnly;
    if (typeof args.newChat === 'boolean') body.newChat = args.newChat;
    if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) body.timeoutMs = args.timeoutMs;
    if (typeof args.doneMarker === 'string') body.doneMarker = args.doneMarker;
    if (typeof args.requireResultFile === 'boolean') body.requireResultFile = args.requireResultFile;
    if (typeof args.promptPrefix === 'string') body.promptPrefix = args.promptPrefix;
    else if (DEFAULT_PROMPT_PREFIX && !body.connector) body.promptPrefix = DEFAULT_PROMPT_PREFIX;

    const { data } = await callRelay('POST', '/tasks', body, 30000);
    if (!data.ok || args.wait === false) {
      return toolResult(data, !data.ok);
    }
    const taskId = data.data && data.data.taskId;
    if (!taskId) {
      return toolResult(data, false);
    }
    const waited = await waitForTaskWithProgress(taskId, args.timeoutMs, requestParams);
    return toolResult(waited, !waited.ok);
  }

  if (name === 'gemini_worker_wait') {
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    if (!taskId) {
      return toolResult({ ok: false, error: { code: 'INVALID_ARGS', message: 'taskId is required' } }, true);
    }
    const waited = await waitForTaskWithProgress(taskId, args.timeoutMs, requestParams);
    return toolResult(waited, !waited.ok);
  }

  if (name === 'gemini_worker_status') {
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    if (!taskId) {
      return toolResult({ ok: false, error: { code: 'INVALID_ARGS', message: 'taskId is required' } }, true);
    }
    const { data } = await callRelay('GET', '/tasks/' + encodeURIComponent(taskId), undefined, 15000);
    return toolResult(data, !data.ok);
  }

  if (name === 'gemini_worker_followup') {
    const workerId = typeof args.workerId === 'string' ? args.workerId.trim() : '';
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!workerId || !prompt) {
      return toolResult({ ok: false, error: { code: 'INVALID_ARGS', message: 'workerId and prompt are required' } }, true);
    }
    const body = { prompt };
    if (typeof args.mode === 'string' && args.mode.trim()) body.mode = args.mode.trim().toLowerCase();
    if (typeof args.model === 'string' && args.model.trim()) body.model = args.model.trim();
    if (typeof args.thinkingLevel === 'string' && args.thinkingLevel.trim()) body.thinkingLevel = args.thinkingLevel.trim();
    if (Array.isArray(args.attachments) && args.attachments.length) body.attachments = args.attachments;
    if (typeof args.connector === 'string' && args.connector.trim()) body.connector = args.connector.trim();
    if (typeof args.projectDir === 'string' && args.projectDir.trim()) {
      const resolvedProj = resolveDirInput(args.projectDir);
      if (resolvedProj !== undefined) body.projectDir = resolvedProj;
    }
    if (typeof args.codingTask === 'boolean') body.codingTask = args.codingTask;
    if (typeof args.readOnly === 'boolean') body.readOnly = args.readOnly;
    if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) body.timeoutMs = args.timeoutMs;
    if (typeof args.requireResultFile === 'boolean') body.requireResultFile = args.requireResultFile;
    if (typeof args.promptPrefix === 'string') body.promptPrefix = args.promptPrefix;
    else if (DEFAULT_PROMPT_PREFIX && !body.connector) body.promptPrefix = DEFAULT_PROMPT_PREFIX;

    const { data } = await callRelay('POST', '/workers/' + encodeURIComponent(workerId) + '/followup', body, 30000);
    if (!data.ok || args.wait === false) {
      return toolResult(data, !data.ok);
    }
    const taskId = data.data && data.data.taskId;
    if (!taskId) {
      return toolResult(data, false);
    }
    const waited = await waitForTaskWithProgress(taskId, args.timeoutMs, requestParams);
    return toolResult(waited, !waited.ok);
  }

  if (name === 'gemini_worker_list') {
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0
      ? Math.floor(args.limit)
      : undefined;
    const tasksPath = limit !== undefined ? ('/tasks?limit=' + encodeURIComponent(String(limit))) : '/tasks';

    const [workersRes, tasksRes] = await Promise.all([
      callRelay('GET', '/workers', undefined, 15000),
      callRelay('GET', tasksPath, undefined, 15000),
    ]);

    if (!workersRes.data.ok) return toolResult(workersRes.data, true);
    if (!tasksRes.data.ok) return toolResult(tasksRes.data, true);

    let tasks = (tasksRes.data.data && Array.isArray(tasksRes.data.data.tasks)) ? tasksRes.data.data.tasks : [];
    if (limit !== undefined && tasks.length > limit) tasks = tasks.slice(0, limit);
    const workers = (workersRes.data.data && Array.isArray(workersRes.data.data.workers)) ? workersRes.data.data.workers : [];

    return toolResult({ ok: true, data: { workers, tasks } }, false);
  }

  if (name === 'gemini_worker_cancel') {
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    if (!taskId) {
      return toolResult({ ok: false, error: { code: 'INVALID_ARGS', message: 'taskId is required' } }, true);
    }
    const { data } = await callRelay('POST', '/tasks/' + encodeURIComponent(taskId) + '/cancel', {}, 15000);
    return toolResult(data, !data.ok);
  }

  throw Object.assign(new Error('Unknown tool: ' + name), { rpcCode: -32602 });
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') {
    sendError(null, -32600, 'Invalid Request');
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const id = hasId ? msg.id : null;
  const method = msg.method;

  if (typeof method !== 'string') {
    if (hasId) sendError(id, -32600, 'Invalid Request: missing method');
    return;
  }

  // Notifications have no id and must not receive a response.
  if (method === 'notifications/initialized' || (!hasId && method.startsWith('notifications/'))) {
    return;
  }

  if (method === 'initialize') {
    sendResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
    return;
  }

  if (method === 'ping') {
    sendResult(id, {});
    return;
  }

  if (method === 'tools/list') {
    sendResult(id, { tools: TOOLS });
    return;
  }

  if (method === 'tools/call') {
    const params = (msg.params && typeof msg.params === 'object') ? msg.params : {};
    const toolName = params.name;
    if (typeof toolName !== 'string' || !toolName) {
      sendError(id, -32602, 'Invalid params: tool name is required');
      return;
    }
    try {
      const result = await handleToolCall(toolName, params.arguments, params);
      sendResult(id, result);
    } catch (e) {
      if (e && typeof e.rpcCode === 'number') {
        sendError(id, e.rpcCode, e.message);
      } else {
        const message = (e && e.message) || String(e);
        logErr('Tool error (' + toolName + '): ' + message);
        sendResult(id, toolResult({ ok: false, error: { code: 'TOOL_ERROR', message } }, true));
      }
    }
    return;
  }

  if (hasId) {
    sendError(id, -32601, 'Method not found: ' + method);
  }
}

let buffer = '';
const activeRequests = new Set();

function enqueueLine(rawLine) {
  const line = rawLine.replace(/\r$/, '').trim();
  if (!line) return;

  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (e) {
    logErr('JSON parse error: ' + ((e && e.message) || String(e)));
    sendError(null, -32700, 'Parse error');
    return;
  }

  const p = Promise.resolve()
    .then(() => handleRequest(parsed))
    .catch((e) => {
      logErr('Unhandled request error: ' + ((e && e.stack) || String(e)));
    })
    .finally(() => {
      activeRequests.delete(p);
    });
  activeRequests.add(p);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    enqueueLine(line);
  }
});

process.stdin.on('end', () => {
  if (buffer.trim()) {
    const rest = buffer;
    buffer = '';
    enqueueLine(rest);
  }
  Promise.allSettled(Array.from(activeRequests)).finally(() => {
    process.exit(0);
  });
});

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

logErr('Started ' + SERVER_INFO.name + ' v' + SERVER_INFO.version + ' -> relay ' + RELAY_URL);
