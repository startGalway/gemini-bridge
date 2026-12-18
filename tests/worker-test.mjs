// Worker integration test: runs the real relay on an isolated port (18766) with a temp
// GB_STATE_DIR, connects a mock extension WebSocket, and spawns the real stdio MCP server
// (mcp/server.mjs) to verify async tasks, resultFile JSON parsing, worker follow-up chatUrl
// reuse, worker listing, and MCP JSON-RPC tool calls.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 18766;
const BASE = 'http://127.0.0.1:' + PORT;
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-worker-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
function check(cond, name, extra) {
  if (cond) {
    passed++;
    console.log('  PASS  ' + name);
  } else {
    console.error('  FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 600) : ''));
    process.exitCode = 1;
  }
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (_) { /* retry */ }
    await sleep(60);
  }
  throw new Error('timeout waiting for ' + label);
}

class McpStdioClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (e) {
          throw new Error('MCP stdout emitted non-JSON line: ' + line);
        }
        if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
  }

  request(method, params, timeoutMs = 15000) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('MCP request timeout for ' + method));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.child.stdin.write(JSON.stringify(payload) + '\n');
    });
  }

  notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this.child.stdin.write(JSON.stringify(payload) + '\n');
  }
}

function parseMcpToolPayload(rpcResp) {
  const text = rpcResp && rpcResp.result && rpcResp.result.content && rpcResp.result.content[0] && rpcResp.result.content[0].text;
  return text ? JSON.parse(text) : null;
}

const relay = spawn(process.execPath, [path.join(ROOT, 'relay', 'server.mjs')], {
  env: {
    ...process.env,
    GB_PORT: String(PORT),
    GB_STATE_DIR: STATE_DIR,
    GB_MIN_INTERVAL_MS: '50',
    GB_JITTER_MS: '0',
    GB_DAILY_LIMIT: '50',
    GB_TIMEOUT_MS: '10000',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});

let ws = null;
let mcpProc = null;
const receivedAsks = [];

function extractResultFileFromPrompt(promptText) {
  const escapedRoot = STATE_DIR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escapedRoot + '[\\\\/][^\\s"\'<>`]+\\.json');
  const m = String(promptText || '').match(re);
  return m ? m[0] : null;
}

try {
  await waitFor(async () => (await fetch(BASE + '/status')).ok, 8000, 'relay start');
  console.log('relay started on port ' + PORT + ' with GB_STATE_DIR=' + STATE_DIR);

  // Connect mock extension WebSocket
  ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws?role=extension');
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('ws error'));
  });
  ws.send(JSON.stringify({ type: 'hello', role: 'extension', version: 'mock-0.2.0', ua: 'node-worker-test' }));
  await waitFor(async () => (await (await fetch(BASE + '/status')).json()).data.extensionConnected, 3000, 'extension registered');

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== 'cmd') return;
    if (msg.cmd !== 'ask') {
      ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: false, error: { code: 'UNKNOWN', message: 'unexpected cmd' } }));
      return;
    }

    const p = msg.payload || {};
    receivedAsks.push(p);

    // Extract target resultFile path directly from the wrappedPrompt contract
    const targetResultFile = extractResultFileFromPrompt(p.prompt);
    const replyUrl = p.chatUrl || (receivedAsks.length === 1
      ? 'https://gemini.google.com/app/test-chat-001'
      : 'https://gemini.google.com/app/test-chat-mcp-002');

    setTimeout(() => {
      if (targetResultFile) {
        fs.mkdirSync(path.dirname(targetResultFile), { recursive: true });
        fs.writeFileSync(targetResultFile, JSON.stringify({
          status: 'done',
          summary: 'Completed mock worker task #' + receivedAsks.length,
          filesChanged: ['src/demo.js'],
          testsRun: ['npm test'],
          notes: 'mock result file written',
        }, null, 2), 'utf8');
      }
      ws.send(JSON.stringify({
        type: 'result',
        id: msg.id,
        ok: true,
        data: {
          text: 'Mock worker reply #' + receivedAsks.length + '\n' + (p.doneMarker || '<<TASK_DONE>>'),
          url: replyUrl,
          title: 'Gemini',
          elapsedMs: 40,
          newChat: !!p.newChat,
          doneMarkerSeen: true,
          autoAllowed: [],
        },
      }));
    }, 60);
  };

  // =========================================================================
  // Part 1: Direct Relay HTTP Async Worker API
  // =========================================================================
  const submitRes = await fetch(BASE + '/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'Implement hello world module',
      worktree: 'D:/mock/worktree-1',
      branch: 'gb-worker-test1',
    }),
  });
  const submitJson = await submitRes.json();
  check(submitRes.status === 202 && submitJson.ok === true, 'POST /tasks returns 202 ok immediately', { status: submitRes.status, submitJson });

  const t1 = submitJson.data || {};
  check(
    typeof t1.taskId === 'string' && t1.taskId.length > 0 &&
    typeof t1.workerId === 'string' && t1.workerId.length > 0 &&
    typeof t1.resultFile === 'string' && t1.resultFile.endsWith('.json') &&
    t1.doneMarker === '<<TASK_DONE>>',
    'POST /tasks returns taskId, workerId, resultFile, and default doneMarker',
    t1,
  );

  // Wait for task 1 to finish
  const task1Done = await waitFor(async () => {
    const r = await (await fetch(BASE + '/tasks/' + encodeURIComponent(t1.taskId))).json();
    return r.ok && r.data && r.data.status === 'done' ? r.data : null;
  }, 5000, 'task 1 done');

  check(receivedAsks.length === 1, 'mock extension received initial ask', receivedAsks.length);
  const ask1 = receivedAsks[0] || {};
  check(
    typeof ask1.prompt === 'string' &&
    ask1.prompt.includes('Implement hello world module') &&
    ask1.prompt.includes('D:/mock/worktree-1') &&
    ask1.prompt.includes(t1.resultFile) &&
    ask1.prompt.includes('<<TASK_DONE>>') &&
    ask1.doneMarker === '<<TASK_DONE>>' &&
    ask1.newChat === true,
    'mock extension received wrappedPrompt, doneMarker, and newChat: true',
    ask1,
  );

  check(
    task1Done.status === 'done' &&
    task1Done.geminiUrl === 'https://gemini.google.com/app/test-chat-001' &&
    task1Done.doneMarkerSeen === true &&
    task1Done.resultJson &&
    task1Done.resultJson.status === 'done' &&
    Array.isArray(task1Done.resultJson.filesChanged) &&
    task1Done.resultJson.filesChanged[0] === 'src/demo.js',
    'GET /tasks/:id returns status=done, geminiUrl, resultJson from resultFile, doneMarkerSeen=true',
    task1Done,
  );

  // Follow-up on the same worker
  const followRes = await fetch(BASE + '/workers/' + encodeURIComponent(t1.workerId) + '/followup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Add unit tests for hello world' }),
  });
  const followJson = await followRes.json();
  check(followRes.status === 202 && followJson.ok === true, 'POST /workers/:id/followup returns 202', { status: followRes.status, followJson });
  const t2 = followJson.data || {};

  const task2Done = await waitFor(async () => {
    const r = await (await fetch(BASE + '/tasks/' + encodeURIComponent(t2.taskId))).json();
    return r.ok && r.data && r.data.status === 'done' ? r.data : null;
  }, 5000, 'followup task 2 done');

  const ask2 = receivedAsks[1] || {};
  check(
    ask2.chatUrl === 'https://gemini.google.com/app/test-chat-001' &&
    ask2.newChat === false,
    'followup sends chatUrl and newChat: false to mock extension',
    ask2,
  );
  check(task2Done.workerId === t1.workerId && task2Done.geminiUrl === 'https://gemini.google.com/app/test-chat-001', 'followup task persisted same workerId and geminiUrl', task2Done);

  // GET /workers
  const workersJson = await (await fetch(BASE + '/workers')).json();
  const foundWorker = workersJson.ok && Array.isArray(workersJson.data.workers)
    ? workersJson.data.workers.find((w) => w.workerId === t1.workerId)
    : null;
  check(
    !!foundWorker && foundWorker.geminiUrl === 'https://gemini.google.com/app/test-chat-001',
    'GET /workers lists worker with persisted geminiUrl',
    foundWorker,
  );

  // GET /status includes new async fields
  const statusJson = await (await fetch(BASE + '/status')).json();
  check(
    statusJson.ok &&
    'activeTaskId' in statusJson.data &&
    typeof statusJson.data.queuedTaskCount === 'number' &&
    statusJson.data.workerCount >= 1,
    'GET /status includes activeTaskId, queuedTaskCount, and workerCount',
    statusJson.data,
  );

  // =========================================================================
  // Part 2: Stdio MCP Server (mcp/server.mjs) over JSON-RPC 2.0
  // =========================================================================
  mcpProc = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
    env: { ...process.env, GB_RELAY: BASE },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const mcp = new McpStdioClient(mcpProc);

  // initialize
  const initResp = await mcp.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'worker-test', version: '0.1.0' },
  });
  check(
    initResp.result &&
    initResp.result.protocolVersion === '2024-11-05' &&
    initResp.result.capabilities &&
    initResp.result.capabilities.tools &&
    initResp.result.serverInfo &&
    initResp.result.serverInfo.name === 'gemini-bridge-worker',
    'MCP initialize returns expected protocolVersion, capabilities, and serverInfo',
    initResp,
  );
  mcp.notify('notifications/initialized');

  // tools/list
  const listToolsResp = await mcp.request('tools/list', {});
  const toolNames = (listToolsResp.result && Array.isArray(listToolsResp.result.tools))
    ? listToolsResp.result.tools.map((t) => t.name)
    : [];
  const expectedTools = [
    'gemini_worker_submit',
    'gemini_worker_wait',
    'gemini_worker_status',
    'gemini_worker_followup',
    'gemini_worker_list',
    'gemini_worker_cancel',
  ];
  check(
    expectedTools.every((n) => toolNames.includes(n)) && toolNames.length === 6,
    'MCP tools/list exposes all 6 worker tools',
    toolNames,
  );

  // tools/call: gemini_worker_submit (explicit wait: false + requireResultFile: true for async-queued + resultFile flow)
  const mcpSubmitResp = await mcp.request('tools/call', {
    name: 'gemini_worker_submit',
    arguments: { prompt: 'MCP submitted task', wait: false, requireResultFile: true },
  });
  const mcpSubmitData = parseMcpToolPayload(mcpSubmitResp);
  check(
    mcpSubmitResp.result && !mcpSubmitResp.result.isError &&
    mcpSubmitData && mcpSubmitData.ok === true &&
    mcpSubmitData.data.status === 'queued' &&
    typeof mcpSubmitData.data.taskId === 'string' &&
    typeof mcpSubmitData.data.workerId === 'string',
    'MCP gemini_worker_submit (wait: false) submits async task',
    mcpSubmitData,
  );
  const mcpTask1 = mcpSubmitData.data;

  // tools/call: gemini_worker_status (poll until done)
  const mcpStatusData = await waitFor(async () => {
    const resp = await mcp.request('tools/call', {
      name: 'gemini_worker_status',
      arguments: { taskId: mcpTask1.taskId },
    });
    const parsed = parseMcpToolPayload(resp);
    return parsed && parsed.ok && parsed.data && parsed.data.status === 'done' ? parsed : null;
  }, 5000, 'MCP gemini_worker_status done');

  check(
    mcpStatusData.data.status === 'done' &&
    mcpStatusData.data.geminiUrl === 'https://gemini.google.com/app/test-chat-mcp-002' &&
    mcpStatusData.data.doneMarkerSeen === true &&
    mcpStatusData.data.resultJson &&
    mcpStatusData.data.resultJson.status === 'done',
    'MCP gemini_worker_status returns completed task with resultJson and geminiUrl',
    mcpStatusData.data,
  );

  // tools/call: gemini_worker_followup (explicit wait: false for async-queued flow)
  const mcpFollowResp = await mcp.request('tools/call', {
    name: 'gemini_worker_followup',
    arguments: { workerId: mcpTask1.workerId, prompt: 'MCP followup revision', wait: false },
  });
  const mcpFollowData = parseMcpToolPayload(mcpFollowResp);
  check(
    mcpFollowResp.result && !mcpFollowResp.result.isError &&
    mcpFollowData && mcpFollowData.ok === true &&
    mcpFollowData.data.workerId === mcpTask1.workerId,
    'MCP gemini_worker_followup submits followup task',
    mcpFollowData,
  );

  await waitFor(async () => {
    const resp = await mcp.request('tools/call', {
      name: 'gemini_worker_status',
      arguments: { taskId: mcpFollowData.data.taskId },
    });
    const parsed = parseMcpToolPayload(resp);
    return parsed && parsed.ok && parsed.data && parsed.data.status === 'done' ? parsed : null;
  }, 5000, 'MCP followup done');

  const ask4 = receivedAsks[3] || {};
  check(
    ask4.chatUrl === 'https://gemini.google.com/app/test-chat-mcp-002' && ask4.newChat === false,
    'MCP followup reuses persisted chatUrl with newChat: false',
    ask4,
  );

  // tools/call: gemini_worker_submit with provider=chatgpt, attachments, and promptPrefix
  const sampleFile = path.join(STATE_DIR, 'sample-note.txt');
  fs.writeFileSync(sampleFile, 'hello multimodal attachment', 'utf8');
  const mcpChatGptResp = await mcp.request('tools/call', {
    name: 'gemini_worker_submit',
    arguments: {
      prompt: 'Inspect the attached note via ChatGPT',
      provider: 'chatgpt',
      promptPrefix: '@webcodex',
      attachments: [sampleFile],
      wait: false,
    },
  });
  const mcpChatGptData = parseMcpToolPayload(mcpChatGptResp);
  check(
    mcpChatGptData && mcpChatGptData.ok === true &&
    mcpChatGptData.data.provider === 'chatgpt' &&
    Array.isArray(mcpChatGptData.data.attachments) &&
    mcpChatGptData.data.attachments.length === 1 &&
    mcpChatGptData.data.attachments[0].name === 'sample-note.txt',
    'MCP submit accepts provider=chatgpt and validates local attachment',
    mcpChatGptData,
  );
  await waitFor(async () => {
    const resp = await mcp.request('tools/call', {
      name: 'gemini_worker_status',
      arguments: { taskId: mcpChatGptData.data.taskId },
    });
    const parsed = parseMcpToolPayload(resp);
    return parsed && parsed.ok && parsed.data && parsed.data.status === 'done' ? parsed : null;
  }, 5000, 'MCP chatgpt attachment task done');
  const ask5 = receivedAsks[4] || {};
  check(
    ask5.provider === 'chatgpt' &&
    String(ask5.prompt || '').startsWith('@webcodex\n') &&
    Array.isArray(ask5.attachments) &&
    ask5.attachments.length === 1 &&
    Buffer.from(ask5.attachments[0].dataBase64, 'base64').toString('utf8') === 'hello multimodal attachment',
    'Relay forwards provider=chatgpt, promptPrefix, and base64-encoded attachment to extension',
    { provider: ask5.provider, promptHead: String(ask5.prompt || '').slice(0, 40), attCount: ask5.attachments && ask5.attachments.length },
  );

  // Missing attachment rejected with 400 ATTACHMENT_NOT_FOUND
  const badAttHttp = await fetch(BASE + '/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'bad file', attachments: [path.join(STATE_DIR, 'missing.png')] }),
  });
  const badAttJson = await badAttHttp.json();
  check(
    badAttHttp.status === 400 && badAttJson && badAttJson.error && badAttJson.error.code === 'ATTACHMENT_NOT_FOUND',
    'Missing attachment rejected with 400 ATTACHMENT_NOT_FOUND',
    { status: badAttHttp.status, badAttJson },
  );

  // tools/call: gemini_worker_list
  const mcpListResp = await mcp.request('tools/call', {
    name: 'gemini_worker_list',
    arguments: { limit: 10 },
  });
  const mcpListData = parseMcpToolPayload(mcpListResp);
  check(
    mcpListResp.result && !mcpListResp.result.isError &&
    mcpListData && mcpListData.ok === true &&
    Array.isArray(mcpListData.data.workers) && mcpListData.data.workers.length >= 2 &&
    Array.isArray(mcpListData.data.tasks) && mcpListData.data.tasks.length >= 4,
    'MCP gemini_worker_list returns combined workers and tasks',
    mcpListData && mcpListData.data ? { workers: mcpListData.data.workers.length, tasks: mcpListData.data.tasks.length } : mcpListData,
  );

  console.log('\nWorker test ' + (process.exitCode ? 'FAILED' : 'PASSED') + ' (' + passed + ' checks)');
} catch (e) {
  console.error('TEST ERROR:', e);
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch (_) { /* ignore */ }
  try { mcpProc && mcpProc.stdin && mcpProc.stdin.end(); } catch (_) { /* ignore */ }
  try { mcpProc && mcpProc.kill(); } catch (_) { /* ignore */ }
  try { relay && relay.kill(); } catch (_) { /* ignore */ }
  await sleep(250);
  try { fs.rmSync(STATE_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(process.exitCode || 0);
}
