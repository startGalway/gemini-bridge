#!/usr/bin/env node
// Gemini Bridge - Zero-dependency stdio MCP server (JSON-RPC 2.0, newline-delimited JSON).
// Exposes async Gemini Worker tools backed by the local Gemini Bridge HTTP relay.
// Diagnostics go ONLY to stderr so stdout remains pure JSON-RPC 2.0.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'gemini-bridge-worker',
  version: '0.4.0',
};

const RELAY_URL = (
  process.env.GB_RELAY ||
  ('http://127.0.0.1:' + (process.env.GB_PORT || 8765))
).replace(/\/+$/, '');
const RELAY_TOKEN = process.env.GB_TOKEN || '';
const DEFAULT_PROMPT_PREFIX = String(process.env.GB_PROMPT_PREFIX || '').trim();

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

async function callRelay(method, apiPath, body, timeoutMs = 30000) {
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

const TOOLS = [
  {
    name: 'gemini_worker_submit',
    description:
      'Submit an asynchronous coding or research task to a Gemini web worker via the local Gemini Bridge relay. Optionally creates an isolated git worktree and branch before submitting.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Task instructions for the Gemini worker.',
        },
        workerId: {
          type: 'string',
          description: 'Optional existing or custom worker ID. Omit to create a new worker.',
        },
        provider: {
          type: 'string',
          enum: ['gemini', 'chatgpt'],
          description: 'Web AI provider to use: "gemini" (default) or "chatgpt".',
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
          description: 'If true and repo is provided, runs git worktree add -b <branch> <worktree> before submitting.',
        },
        newChat: {
          type: 'boolean',
          description: 'Whether to start a new Gemini chat. Defaults to true for new workers and false for existing workers.',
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
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_worker_status',
    description:
      'Check the current status, output text, resultJson, geminiUrl, and metadata of an async Gemini worker task.',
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
      'Send a follow-up prompt to an existing Gemini worker, reusing its saved Gemini chat URL, worktree, and branch.',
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
        timeoutMs: {
          type: 'number',
          description: 'Optional timeout in milliseconds for this follow-up task.',
        },
        attachments: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional array of local file paths to upload with this follow-up prompt.',
        },
        promptPrefix: {
          type: 'string',
          description: 'Optional prefix prepended to the follow-up prompt (e.g. "@workspace" or your custom MCP connector mention). Overrides GB_PROMPT_PREFIX when set; pass "" to disable.',
        },
      },
      required: ['workerId', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_worker_list',
    description:
      'List known Gemini workers and recent async tasks from the local Gemini Bridge relay.',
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
      'Cancel a queued Gemini worker task before it starts running.',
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

async function handleToolCall(name, rawArgs) {
  const args = (rawArgs && typeof rawArgs === 'object') ? rawArgs : {};

  if (name === 'gemini_worker_submit') {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) {
      return toolResult({ ok: false, error: { code: 'INVALID_ARGS', message: 'prompt is required and must be a non-empty string' } }, true);
    }

    let workerId = args.workerId ? String(args.workerId).trim() : undefined;
    let worktree = args.worktree ? String(args.worktree).trim() : undefined;
    let branch = args.branch ? String(args.branch).trim() : undefined;

    if (args.createWorktree === true) {
      if (!args.repo || !String(args.repo).trim()) {
        return toolResult({ ok: false, error: { code: 'INVALID_ARGS', message: 'repo is required when createWorktree is true' } }, true);
      }
      const wt = await createGitWorktree({
        repo: String(args.repo).trim(),
        workerId,
        worktree,
        branch,
      });
      worktree = wt.worktree;
      branch = wt.branch;
      if (!workerId) workerId = wt.generatedWorkerId;
    }

    const body = { prompt };
    if (workerId !== undefined) body.workerId = workerId;
    if (typeof args.provider === 'string' && args.provider.trim()) body.provider = args.provider.trim();
    if (Array.isArray(args.attachments) && args.attachments.length) body.attachments = args.attachments;
    if (worktree !== undefined) body.worktree = worktree;
    if (branch !== undefined) body.branch = branch;
    if (typeof args.newChat === 'boolean') body.newChat = args.newChat;
    if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) body.timeoutMs = args.timeoutMs;
    if (typeof args.doneMarker === 'string') body.doneMarker = args.doneMarker;
    if (typeof args.promptPrefix === 'string') body.promptPrefix = args.promptPrefix;
    else if (DEFAULT_PROMPT_PREFIX) body.promptPrefix = DEFAULT_PROMPT_PREFIX;

    const { data } = await callRelay('POST', '/tasks', body, 30000);
    return toolResult(data, !data.ok);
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
    if (Array.isArray(args.attachments) && args.attachments.length) body.attachments = args.attachments;
    if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) body.timeoutMs = args.timeoutMs;
    if (typeof args.promptPrefix === 'string') body.promptPrefix = args.promptPrefix;
    else if (DEFAULT_PROMPT_PREFIX) body.promptPrefix = DEFAULT_PROMPT_PREFIX;

    const { data } = await callRelay('POST', '/workers/' + encodeURIComponent(workerId) + '/followup', body, 30000);
    return toolResult(data, !data.ok);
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
      const result = await handleToolCall(toolName, params.arguments);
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
let processingChain = Promise.resolve();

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

  processingChain = processingChain
    .then(() => handleRequest(parsed))
    .catch((e) => {
      logErr('Unhandled request error: ' + ((e && e.stack) || String(e)));
    });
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
  processingChain.finally(() => {
    process.exit(0);
  });
});

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

logErr('Started ' + SERVER_INFO.name + ' v' + SERVER_INFO.version + ' -> relay ' + RELAY_URL);
