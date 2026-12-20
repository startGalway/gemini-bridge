// Gemini Bridge v0.5.1 UX Improvements Test Suite.
// Uses isolated ports (relay: 18771, dummy non-GB server: 18772, setup test port: 18773/18774)
// and temporary GB_STATE_DIR (never touches live port 8765). Always restores
// extension/relay-defaults.json to ws://127.0.0.1:8765/ws in finally.
//
// Verifies:
// - Fix #1: Port auto-selection, non-GB service detection, extension/relay-defaults.json,
//           manifest.json v0.5.1, and background.js discoverRelayUrl.
// - Fix #2: Event-driven callback wait (GET /tasks/:id/wait instant wakeup < 250ms,
//           cancellation wakeup, 404 handling, MCP gemini_worker_submit default wait: true,
//           wait: false + gemini_worker_wait, gemini_worker_followup default wait: true
//           reusing chatUrl, and CLI ask.mjs --submit --wait).
// - Fix #3: Clean prompt contract (zero local path / resultFile leakage on plain research
//           tasks; full [Worker Execution Contract] on worktree or requireResultFile tasks).

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RELAY_PORT = 18771;
const DUMMY_PORT = 18772;
const SETUP_TEST_PORT = 18773;
const SETUP_SKIP_PORT = 18774;
const BASE = 'http://127.0.0.1:' + RELAY_PORT;

const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-v051-ux-'));
const RELAY_DEFAULTS_FILE = path.join(ROOT, 'extension', 'relay-defaults.json');
const DEFAULT_RELAY_DEFAULTS_CONTENT = '{ "relayUrl": "ws://127.0.0.1:8765/ws" }\n';
const ORIGINAL_RELAY_DEFAULTS_CONTENT = fs.existsSync(RELAY_DEFAULTS_FILE)
  ? fs.readFileSync(RELAY_DEFAULTS_FILE, 'utf8')
  : DEFAULT_RELAY_DEFAULTS_CONTENT;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;

function check(cond, name, extra) {
  if (cond) {
    passed++;
    console.log('  PASS  ' + name);
  } else {
    console.error('  FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 700) : ''));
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
    await sleep(50);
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
        const msg = JSON.parse(line);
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

async function runNodeScript(scriptPath, args, envExtra = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...envExtra },
      timeout: 15000,
      windowsHide: true,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (e) {
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout || ''),
      stderr: String(e.stderr || e.message || ''),
    };
  }
}

function startDummyHttpServer(port) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'unrelated-dummy-server' }));
    });
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

const relay = spawn(process.execPath, [path.join(ROOT, 'relay', 'server.mjs')], {
  env: {
    ...process.env,
    GB_PORT: String(RELAY_PORT),
    GB_STATE_DIR: STATE_DIR,
    GB_MIN_INTERVAL_MS: '20',
    GB_JITTER_MS: '0',
    GB_DAILY_LIMIT: '50',
    GB_TIMEOUT_MS: '15000',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});

let dummyServer = null;
let ws = null;
let mcpProc = null;

// Track asks received by mock extension & timestamps when mock sends replies
const receivedAsks = [];
const replyTimestamps = new Map(); // askIndex -> timestamp ms
let mockAskDelayMs = 400;

try {
  await waitFor(async () => (await fetch(BASE + '/status')).ok, 8000, 'relay start');
  console.log('relay v0.5.1 started on port ' + RELAY_PORT + ' (state=' + STATE_DIR + ')');

  // =========================================================================
  // Fix #1: Port Auto-Selection & extension/relay-defaults.json
  // =========================================================================
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  check(
    manifest.version === '0.5.2' &&
    Array.isArray(manifest.host_permissions) &&
    manifest.host_permissions.includes('http://127.0.0.1/*'),
    'extension/manifest.json is v0.5.2 with http://127.0.0.1/* host_permission',
    { version: manifest.version, host_permissions: manifest.host_permissions },
  );

  let initialDefaultsJson = null;
  try {
    initialDefaultsJson = JSON.parse(fs.readFileSync(RELAY_DEFAULTS_FILE, 'utf8'));
  } catch (_) { /* invalid json */ }
  check(
    initialDefaultsJson && initialDefaultsJson.relayUrl === 'ws://127.0.0.1:8765/ws',
    'extension/relay-defaults.json is valid JSON defaulting to ws://127.0.0.1:8765/ws',
    initialDefaultsJson,
  );

  const bgSource = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
  check(
    bgSource.includes('async function discoverRelayUrl()') &&
    bgSource.includes('relay-defaults.json') &&
    bgSource.includes('relayUrlManual') &&
    bgSource.includes('consecutiveFailures'),
    'extension/background.js implements discoverRelayUrl, relay-defaults.json, relayUrlManual, and consecutiveFailures',
  );

  // Start a dummy non-Gemini-Bridge HTTP server on DUMMY_PORT (18772)
  dummyServer = await startDummyHttpServer(DUMMY_PORT);

  // setup.mjs against occupied non-GB port with start enabled detects unrelated process
  const occupiedRun = await runNodeScript(
    path.join(ROOT, 'scripts', 'setup.mjs'),
    ['--agent', 'none', '--port', String(DUMMY_PORT), '--no-write-ext-defaults', '--json'],
  );
  check(
    occupiedRun.exitCode !== 0 &&
    occupiedRun.stderr.toLowerCase().includes('occupied by another process'),
    'setup.mjs distinguishes unrelated HTTP server on occupied port from Gemini Bridge relay',
    { exitCode: occupiedRun.exitCode, stderr: occupiedRun.stderr.trim() },
  );

  // setup.mjs detects live Gemini Bridge relay on RELAY_PORT (18771) without modifying relay-defaults.json
  const liveRelayRun = await runNodeScript(
    path.join(ROOT, 'scripts', 'setup.mjs'),
    ['--agent', 'none', '--port', String(RELAY_PORT), '--no-start', '--no-write-ext-defaults', '--json'],
  );
  const liveRelayReport = liveRelayRun.exitCode === 0 ? JSON.parse(liveRelayRun.stdout) : null;
  check(
    liveRelayRun.exitCode === 0 &&
    liveRelayReport &&
    liveRelayReport.ok === true &&
    liveRelayReport.relayRunning === true &&
    liveRelayReport.relayVersion === '0.5.2' &&
    liveRelayReport.extensionDefaultsWritten === false,
    'setup.mjs recognizes live Gemini Bridge v0.5.2 relay and honors --no-write-ext-defaults',
    liveRelayReport || liveRelayRun.stderr,
  );

  // setup.mjs --agent none --port <freePort> --no-start --json writes matching relayUrl into extension/relay-defaults.json
  const writeDefaultsRun = await runNodeScript(
    path.join(ROOT, 'scripts', 'setup.mjs'),
    ['--agent', 'none', '--port', String(SETUP_TEST_PORT), '--no-start', '--json'],
  );
  const writeDefaultsReport = writeDefaultsRun.exitCode === 0 ? JSON.parse(writeDefaultsRun.stdout) : null;
  const writtenDefaultsJson = JSON.parse(fs.readFileSync(RELAY_DEFAULTS_FILE, 'utf8'));
  check(
    writeDefaultsRun.exitCode === 0 &&
    writeDefaultsReport &&
    writeDefaultsReport.ok === true &&
    writeDefaultsReport.port === SETUP_TEST_PORT &&
    writeDefaultsReport.extensionDefaultsWritten === true &&
    typeof writeDefaultsReport.portAutoSelected === 'boolean' &&
    writtenDefaultsJson &&
    writtenDefaultsJson.relayUrl === 'ws://127.0.0.1:' + SETUP_TEST_PORT + '/ws',
    'setup.mjs --agent none --port <freePort> --no-start --json writes matching relayUrl to extension/relay-defaults.json',
    { report: writeDefaultsReport, writtenDefaultsJson },
  );

  // Verify --no-write-ext-defaults preserves existing extension/relay-defaults.json
  const skipDefaultsRun = await runNodeScript(
    path.join(ROOT, 'scripts', 'setup.mjs'),
    ['--agent', 'none', '--port', String(SETUP_SKIP_PORT), '--no-start', '--no-write-ext-defaults', '--json'],
  );
  const stillTestPortJson = JSON.parse(fs.readFileSync(RELAY_DEFAULTS_FILE, 'utf8'));
  check(
    skipDefaultsRun.exitCode === 0 &&
    stillTestPortJson.relayUrl === 'ws://127.0.0.1:' + SETUP_TEST_PORT + '/ws',
    'setup.mjs --no-write-ext-defaults does not overwrite extension/relay-defaults.json',
    stillTestPortJson,
  );

  // Restore extension/relay-defaults.json immediately (also guarded in finally)
  fs.writeFileSync(RELAY_DEFAULTS_FILE, ORIGINAL_RELAY_DEFAULTS_CONTENT, 'utf8');

  // =========================================================================
  // Connect Mock Extension WebSocket to Isolated Relay (port 18771)
  // =========================================================================
  ws = new WebSocket('ws://127.0.0.1:' + RELAY_PORT + '/ws?role=extension');
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('ws error'));
  });
  ws.send(JSON.stringify({ type: 'hello', role: 'extension', version: '0.5.1-mock', ua: 'v051-ux-test' }));
  await waitFor(
    async () => (await (await fetch(BASE + '/status')).json()).data.extensionConnected,
    3000,
    'extension registered',
  );

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== 'cmd') return;
    if (msg.cmd !== 'ask') {
      ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: false, error: { code: 'UNKNOWN', message: 'unexpected cmd' } }));
      return;
    }

    const askIndex = receivedAsks.length;
    const p = msg.payload || {};
    receivedAsks.push(p);

    const delay = mockAskDelayMs;
    const replyUrl = p.chatUrl || ('https://gemini.google.com/app/v051-chat-' + (askIndex + 1));

    setTimeout(() => {
      replyTimestamps.set(askIndex, Date.now());
      ws.send(JSON.stringify({
        type: 'result',
        id: msg.id,
        ok: true,
        data: {
          text: 'Mock v0.5.1 reply #' + (askIndex + 1) + '\n' + (p.doneMarker || '<<TASK_DONE>>'),
          url: replyUrl,
          title: 'Gemini',
          activeModel: p.model ? ('Active:' + p.model) : 'Neon',
          activeThinkingLevel: p.thinkingLevel ? ('Level:' + p.thinkingLevel) : undefined,
          elapsedMs: delay,
          newChat: !!p.newChat,
          doneMarkerSeen: true,
          autoAllowed: [],
        },
      }));
    }, delay);
  };

  // =========================================================================
  // Fix #2 (HTTP) & Fix #3 (Plain Research Prompt — Zero Path Leakage)
  // =========================================================================
  mockAskDelayMs = 400;
  const plainSubmitRes = await fetch(BASE + '/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'Summarize quantum error correction in 3 bullets.',
    }),
  });
  const plainSubmitJson = await plainSubmitRes.json();
  check(
    plainSubmitRes.status === 202 && plainSubmitJson.ok === true && plainSubmitJson.data.status === 'queued',
    'POST /tasks returns 202 queued immediately',
    plainSubmitJson,
  );
  const plainTaskId = plainSubmitJson.data.taskId;

  // Wait via GET /tasks/:id/wait (event-driven callback)
  const waitRes = await fetch(BASE + '/tasks/' + encodeURIComponent(plainTaskId) + '/wait?timeoutMs=10000');
  const waitResolvedAt = Date.now();
  const waitJson = await waitRes.json();
  const replySentAt = replyTimestamps.get(0);
  const wakeupLatencyMs = typeof replySentAt === 'number' ? (waitResolvedAt - replySentAt) : -1;

  check(
    waitRes.status === 200 &&
    waitJson.ok === true &&
    waitJson.timedOut === false &&
    waitJson.data &&
    waitJson.data.status === 'done' &&
    typeof waitJson.data.text === 'string' &&
    waitJson.data.text.includes('Mock v0.5.1 reply #1') &&
    wakeupLatencyMs >= 0 &&
    wakeupLatencyMs < 250,
    'GET /tasks/:id/wait resolves immediately via event callback (< 250ms after 400ms delayed reply; actual=' + wakeupLatencyMs + 'ms)',
    { status: waitRes.status, timedOut: waitJson.timedOut, wakeupLatencyMs, taskStatus: waitJson.data && waitJson.data.status },
  );

  // Verify GET /tasks/:id/wait on already-terminal task returns immediately
  const tAlready0 = Date.now();
  const alreadyRes = await fetch(BASE + '/tasks/' + encodeURIComponent(plainTaskId) + '/wait?timeoutMs=5000');
  const alreadyMs = Date.now() - tAlready0;
  const alreadyJson = await alreadyRes.json();
  check(
    alreadyRes.status === 200 &&
    alreadyJson.ok === true &&
    alreadyJson.timedOut === false &&
    alreadyJson.data.status === 'done' &&
    alreadyMs < 250,
    'GET /tasks/:id/wait returns immediately for already-completed task (' + alreadyMs + 'ms)',
    { alreadyMs, timedOut: alreadyJson.timedOut },
  );

  // Verify GET /tasks/<missing>/wait returns 404 TASK_NOT_FOUND
  const missingWaitRes = await fetch(BASE + '/tasks/t-does-not-exist/wait?timeoutMs=5000');
  const missingWaitJson = await missingWaitRes.json();
  check(
    missingWaitRes.status === 404 &&
    missingWaitJson.ok === false &&
    missingWaitJson.error &&
    missingWaitJson.error.code === 'TASK_NOT_FOUND',
    'GET /tasks/:id/wait returns 404 TASK_NOT_FOUND for unknown taskId',
    { status: missingWaitRes.status, missingWaitJson },
  );

  // Fix #3 check 1: Plain research task has ZERO path / resultFile / contract leakage
  const plainAsk = receivedAsks[0] || {};
  const plainWrapped = String(plainAsk.prompt || '');
  const stateDirForward = STATE_DIR.replace(/\\/g, '/');
  const tmpDirName = path.basename(STATE_DIR);
  check(
    plainWrapped.includes('Summarize quantum error correction in 3 bullets.') &&
    plainWrapped.includes('<<TASK_DONE>>') &&
    !plainWrapped.includes('[Worker Execution Contract]') &&
    !plainWrapped.includes('results/') &&
    !plainWrapped.includes('results\\') &&
    !plainWrapped.includes(STATE_DIR) &&
    !plainWrapped.includes(stateDirForward) &&
    !plainWrapped.includes(tmpDirName) &&
    !plainWrapped.includes('.json') &&
    typeof waitJson.data.resultFile === 'string' &&
    waitJson.data.resultFile.endsWith('.json'),
    'Fix #3: Plain research task wrappedPrompt includes <<TASK_DONE>> with ZERO [Worker Execution Contract], results/, or local path leakage',
    { wrappedPrompt: plainWrapped, resultFile: waitJson.data.resultFile },
  );

  // Verify cancellation immediately wakes up GET /tasks/:id/wait
  mockAskDelayMs = 450;
  const blockerSub = await (await fetch(BASE + '/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Blocking task so next stays queued' }),
  })).json();
  const cancelTargetSub = await (await fetch(BASE + '/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Queued task to cancel while waited' }),
  })).json();
  const cancelTargetId = cancelTargetSub.data.taskId;
  const cancelWaitPromise = fetch(BASE + '/tasks/' + encodeURIComponent(cancelTargetId) + '/wait?timeoutMs=10000')
    .then(async (r) => ({ status: r.status, json: await r.json(), at: Date.now() }));
  await sleep(40);
  const cancelSentAt = Date.now();
  const cancelRes = await fetch(BASE + '/tasks/' + encodeURIComponent(cancelTargetId) + '/cancel', { method: 'POST' });
  const cancelWaitResult = await cancelWaitPromise;
  const cancelWakeMs = cancelWaitResult.at - cancelSentAt;
  check(
    cancelRes.status === 200 &&
    cancelWaitResult.status === 200 &&
    cancelWaitResult.json.ok === true &&
    cancelWaitResult.json.timedOut === false &&
    cancelWaitResult.json.data.status === 'cancelled' &&
    cancelWakeMs < 250,
    'Cancelling a queued task wakes GET /tasks/:id/wait immediately (' + cancelWakeMs + 'ms)',
    { cancelWakeMs, status: cancelWaitResult.json.data && cancelWaitResult.json.data.status },
  );
  // Wait for blocker task to finish before proceeding to MCP tests
  await fetch(BASE + '/tasks/' + encodeURIComponent(blockerSub.data.taskId) + '/wait?timeoutMs=10000');

  // =========================================================================
  // Fix #3 check 2 & 3: Worktree task & requireResultFile: true task
  // =========================================================================
  mockAskDelayMs = 100;
  const codingSub = await (await fetch(BASE + '/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'Refactor auth middleware',
      worktree: 'D:/mock/v051-worktree',
      branch: 'gb-v051-auth',
    }),
  })).json();
  const codingDone = await (await fetch(BASE + '/tasks/' + encodeURIComponent(codingSub.data.taskId) + '/wait?timeoutMs=10000')).json();
  const codingAsk = receivedAsks[receivedAsks.length - 1] || {};
  const codingWrapped = String(codingAsk.prompt || '');
  check(
    codingDone.ok === true &&
    codingDone.data.status === 'done' &&
    codingWrapped.includes('[Worker Execution Contract]') &&
    codingWrapped.includes('Target worktree: D:/mock/v051-worktree') &&
    codingWrapped.includes('Target branch: gb-v051-auth') &&
    codingWrapped.includes(codingSub.data.resultFile) &&
    codingWrapped.includes('<<TASK_DONE>>'),
    'Fix #3: Coding task WITH worktree includes [Worker Execution Contract], Target worktree, resultFile, and <<TASK_DONE>>',
    { codingWrapped: codingWrapped.slice(0, 400) },
  );

  const reqFileSub = await (await fetch(BASE + '/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'Audit dependencies and write JSON report',
      requireResultFile: true,
    }),
  })).json();
  const reqFileDone = await (await fetch(BASE + '/tasks/' + encodeURIComponent(reqFileSub.data.taskId) + '/wait?timeoutMs=10000')).json();
  const reqFileAsk = receivedAsks[receivedAsks.length - 1] || {};
  const reqFileWrapped = String(reqFileAsk.prompt || '');
  check(
    reqFileDone.ok === true &&
    reqFileDone.data.status === 'done' &&
    reqFileWrapped.includes('[Worker Execution Contract]') &&
    reqFileWrapped.includes(reqFileSub.data.resultFile) &&
    reqFileWrapped.includes('<<TASK_DONE>>') &&
    !reqFileWrapped.includes('Target worktree:'),
    'Fix #3: Task WITH requireResultFile: true includes [Worker Execution Contract], resultFile, and <<TASK_DONE>>',
    { reqFileWrapped: reqFileWrapped.slice(0, 400) },
  );

  // =========================================================================
  // Fix #2 (MCP): Default wait: true, wait: false + gemini_worker_wait,
  //               and gemini_worker_followup default wait: true
  // =========================================================================
  mcpProc = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
    env: { ...process.env, GB_RELAY: BASE },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const mcp = new McpStdioClient(mcpProc);

  const initResp = await mcp.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'v051-ux-test', version: '0.5.1' },
  });
  check(
    initResp.result &&
    initResp.result.serverInfo &&
    initResp.result.serverInfo.name === 'gemini-bridge-worker' &&
    initResp.result.serverInfo.version === '0.5.2',
    'MCP server initialize reports v0.5.2',
    initResp.result && initResp.result.serverInfo,
  );
  mcp.notify('notifications/initialized');

  // 1) MCP gemini_worker_submit with default wait: true completes in ONE single MCP tool call!
  mockAskDelayMs = 200;
  const mcpOneCallResp = await mcp.request('tools/call', {
    name: 'gemini_worker_submit',
    arguments: { prompt: 'One-call default wait task' },
  });
  const mcpOneCallData = parseMcpToolPayload(mcpOneCallResp);
  check(
    mcpOneCallResp.result && !mcpOneCallResp.result.isError &&
    mcpOneCallData &&
    mcpOneCallData.ok === true &&
    mcpOneCallData.timedOut === false &&
    mcpOneCallData.data &&
    mcpOneCallData.data.status === 'done' &&
    typeof mcpOneCallData.data.text === 'string' &&
    mcpOneCallData.data.text.includes('Mock v0.5.1 reply') &&
    typeof mcpOneCallData.data.geminiUrl === 'string',
    'MCP gemini_worker_submit (default wait: true) returns status="done" + text in ONE single tool call',
    mcpOneCallData,
  );
  const oneCallWorkerId = mcpOneCallData.data.workerId;
  const oneCallChatUrl = mcpOneCallData.data.geminiUrl;

  // 2) MCP gemini_worker_followup with default wait: true completes in ONE call reusing chatUrl!
  const mcpFollowOneCallResp = await mcp.request('tools/call', {
    name: 'gemini_worker_followup',
    arguments: { workerId: oneCallWorkerId, prompt: 'One-call follow-up check' },
  });
  const mcpFollowOneCallData = parseMcpToolPayload(mcpFollowOneCallResp);
  const followupAsk = receivedAsks[receivedAsks.length - 1] || {};
  check(
    mcpFollowOneCallResp.result && !mcpFollowOneCallResp.result.isError &&
    mcpFollowOneCallData &&
    mcpFollowOneCallData.ok === true &&
    mcpFollowOneCallData.timedOut === false &&
    mcpFollowOneCallData.data &&
    mcpFollowOneCallData.data.status === 'done' &&
    mcpFollowOneCallData.data.workerId === oneCallWorkerId &&
    mcpFollowOneCallData.data.geminiUrl === oneCallChatUrl &&
    followupAsk.chatUrl === oneCallChatUrl &&
    followupAsk.newChat === false,
    'MCP gemini_worker_followup (default wait: true) returns status="done" in ONE call reusing chatUrl',
    { data: mcpFollowOneCallData && mcpFollowOneCallData.data, askChatUrl: followupAsk.chatUrl, askNewChat: followupAsk.newChat },
  );

  // 3) MCP gemini_worker_submit with wait: false returns queued immediately, then gemini_worker_wait returns done!
  mockAskDelayMs = 250;
  const mcpAsyncSubmitResp = await mcp.request('tools/call', {
    name: 'gemini_worker_submit',
    arguments: { prompt: 'Batch async task with wait: false', wait: false },
  });
  const mcpAsyncSubmitData = parseMcpToolPayload(mcpAsyncSubmitResp);
  check(
    mcpAsyncSubmitResp.result && !mcpAsyncSubmitResp.result.isError &&
    mcpAsyncSubmitData &&
    mcpAsyncSubmitData.ok === true &&
    mcpAsyncSubmitData.data &&
    mcpAsyncSubmitData.data.status === 'queued' &&
    typeof mcpAsyncSubmitData.data.taskId === 'string',
    'MCP gemini_worker_submit with wait: false returns status="queued" immediately',
    mcpAsyncSubmitData,
  );

  const mcpWaitResp = await mcp.request('tools/call', {
    name: 'gemini_worker_wait',
    arguments: { taskId: mcpAsyncSubmitData.data.taskId, timeoutMs: 10000 },
  });
  const mcpWaitData = parseMcpToolPayload(mcpWaitResp);
  check(
    mcpWaitResp.result && !mcpWaitResp.result.isError &&
    mcpWaitData &&
    mcpWaitData.ok === true &&
    mcpWaitData.timedOut === false &&
    mcpWaitData.data &&
    mcpWaitData.data.taskId === mcpAsyncSubmitData.data.taskId &&
    mcpWaitData.data.status === 'done' &&
    typeof mcpWaitData.data.text === 'string' &&
    mcpWaitData.data.text.includes('Mock v0.5.1 reply'),
    'MCP gemini_worker_wait({ taskId }) resolves with status="done" + text upon completion',
    mcpWaitData,
  );

  // 4) CLI agent/ask.mjs --submit --wait --model thinking --thinking-level high
  mockAskDelayMs = 100;
  const cliWaitRun = await runNodeScript(
    path.join(ROOT, 'agent', 'ask.mjs'),
    ['--submit', '--wait', '--model', 'thinking', '--thinking-level', 'high', '--json', 'CLI event-driven wait check'],
    { GB_RELAY: BASE },
  );
  const cliWaitJson = cliWaitRun.exitCode === 0 ? JSON.parse(cliWaitRun.stdout) : null;
  const cliWaitAsk = receivedAsks[receivedAsks.length - 1] || {};
  check(
    cliWaitRun.exitCode === 0 &&
    cliWaitJson &&
    cliWaitJson.ok === true &&
    cliWaitJson.data &&
    cliWaitJson.data.status === 'done' &&
    cliWaitAsk.model === 'thinking' &&
    cliWaitAsk.thinkingLevel === 'high' &&
    cliWaitJson.data.model === 'thinking' &&
    cliWaitJson.data.activeModel === 'Active:thinking' &&
    cliWaitJson.data.thinkingLevel === 'high' &&
    cliWaitJson.data.activeThinkingLevel === 'Level:high',
    'CLI agent/ask.mjs --submit --wait --model thinking --thinking-level high forwards both & persists active states',
    { cliWaitJson: cliWaitJson && cliWaitJson.data, askModel: cliWaitAsk.model, askThinking: cliWaitAsk.thinkingLevel, stderr: cliWaitRun.stderr },
  );

  // 5) Model & thinkingLevel passthrough: MCP submit (Neon + high) -> followup inherits -> followup overrides to (pro + low)
  const mcpModelSubmitResp = await mcp.request('tools/call', {
    name: 'gemini_worker_submit',
    arguments: { prompt: 'Test model + thinkingLevel selection', model: 'fast', thinkingLevel: 'high' },
  });
  const mcpModelSubmitData = parseMcpToolPayload(mcpModelSubmitResp);
  const modelSubmitAsk = receivedAsks[receivedAsks.length - 1] || {};
  check(
    mcpModelSubmitResp.result && !mcpModelSubmitResp.result.isError &&
    mcpModelSubmitData &&
    mcpModelSubmitData.ok === true &&
    mcpModelSubmitData.data.status === 'done' &&
    modelSubmitAsk.model === 'fast' &&
    modelSubmitAsk.thinkingLevel === 'high' &&
    mcpModelSubmitData.data.model === 'fast' &&
    mcpModelSubmitData.data.activeModel === 'Active:fast' &&
    mcpModelSubmitData.data.thinkingLevel === 'high' &&
    mcpModelSubmitData.data.activeThinkingLevel === 'Level:high',
    'MCP gemini_worker_submit forwards model="fast" & thinkingLevel="high" and records active values',
    { data: mcpModelSubmitData && mcpModelSubmitData.data, askModel: modelSubmitAsk.model, askThinking: modelSubmitAsk.thinkingLevel },
  );
  const modelWorkerId = mcpModelSubmitData.data.workerId;

  const mcpModelInheritResp = await mcp.request('tools/call', {
    name: 'gemini_worker_followup',
    arguments: { workerId: modelWorkerId, prompt: 'Follow-up inheriting worker model & thinkingLevel' },
  });
  const mcpModelInheritData = parseMcpToolPayload(mcpModelInheritResp);
  const modelInheritAsk = receivedAsks[receivedAsks.length - 1] || {};
  check(
    mcpModelInheritResp.result && !mcpModelInheritResp.result.isError &&
    mcpModelInheritData &&
    mcpModelInheritData.ok === true &&
    modelInheritAsk.model === 'fast' &&
    modelInheritAsk.thinkingLevel === 'high' &&
    mcpModelInheritData.data.model === 'fast' &&
    mcpModelInheritData.data.activeModel === 'Active:fast' &&
    mcpModelInheritData.data.thinkingLevel === 'high' &&
    mcpModelInheritData.data.activeThinkingLevel === 'Level:high',
    'MCP gemini_worker_followup inherits worker model="fast" & thinkingLevel="high" when omitted',
    { data: mcpModelInheritData && mcpModelInheritData.data, askModel: modelInheritAsk.model, askThinking: modelInheritAsk.thinkingLevel },
  );

  const mcpModelOverrideResp = await mcp.request('tools/call', {
    name: 'gemini_worker_followup',
    arguments: { workerId: modelWorkerId, prompt: 'Follow-up switching to pro + low', model: 'pro', thinkingLevel: 'low' },
  });
  const mcpModelOverrideData = parseMcpToolPayload(mcpModelOverrideResp);
  const modelOverrideAsk = receivedAsks[receivedAsks.length - 1] || {};
  check(
    mcpModelOverrideResp.result && !mcpModelOverrideResp.result.isError &&
    mcpModelOverrideData &&
    mcpModelOverrideData.ok === true &&
    modelOverrideAsk.model === 'pro' &&
    modelOverrideAsk.thinkingLevel === 'low' &&
    mcpModelOverrideData.data.model === 'pro' &&
    mcpModelOverrideData.data.activeModel === 'Active:pro' &&
    mcpModelOverrideData.data.thinkingLevel === 'low' &&
    mcpModelOverrideData.data.activeThinkingLevel === 'Level:low',
    'MCP gemini_worker_followup overrides model to "pro" & thinkingLevel to "low"',
    { data: mcpModelOverrideData && mcpModelOverrideData.data, askModel: modelOverrideAsk.model, askThinking: modelOverrideAsk.thinkingLevel },
  );

  console.log('\nv0.5.1 UX test ' + (process.exitCode ? 'FAILED' : 'PASSED') + ' (' + passed + ' checks)');
} catch (e) {
  console.error('TEST ERROR:', e);
  process.exitCode = 1;
} finally {
  // Always restore extension/relay-defaults.json to ws://127.0.0.1:8765/ws
  try {
    fs.writeFileSync(RELAY_DEFAULTS_FILE, ORIGINAL_RELAY_DEFAULTS_CONTENT, 'utf8');
  } catch (_) { /* ignore */ }
  try { dummyServer && dummyServer.close(); } catch (_) { /* ignore */ }
  try { ws && ws.close(); } catch (_) { /* ignore */ }
  try { mcpProc && mcpProc.stdin && mcpProc.stdin.end(); } catch (_) { /* ignore */ }
  try { mcpProc && mcpProc.kill(); } catch (_) { /* ignore */ }
  try { relay && relay.kill(); } catch (_) { /* ignore */ }
  await sleep(250);
  try { fs.rmSync(STATE_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(process.exitCode || 0);
}
