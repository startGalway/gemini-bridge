// Remote Workspace MCP & Relay Web UI integration test (v0.5.0).
// Runs the real relay on isolated port 18767 and spawns the built-in Streamable HTTP
// Workspace MCP server on isolated port 18768 using temporary GB_STATE_DIR, workspace,
// and worktree directories (never touches live port 8765).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RELAY_PORT = 18767;
const REMOTE_MCP_PORT = 18768;
const RELAY_BASE = 'http://127.0.0.1:' + RELAY_PORT;
const REMOTE_BASE = 'http://127.0.0.1:' + REMOTE_MCP_PORT;

const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-remote-state-'));
const WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-remote-ws-'));
const WORKTREE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-remote-wt-'));
const OUTSIDE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-remote-outside-'));
const OUTSIDE_SECRET_FILE = path.join(OUTSIDE_DIR, 'secret.txt');
fs.writeFileSync(OUTSIDE_SECRET_FILE, 'do-not-read-outside', 'utf8');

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

function samePath(a, b) {
  if (!a || !b) return false;
  let ra = path.resolve(a);
  let rb = path.resolve(b);
  try { ra = fs.realpathSync(ra); } catch (_) { /* ignore */ }
  try { rb = fs.realpathSync(rb); } catch (_) { /* ignore */ }
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (_) { /* retry */ }
    await sleep(80);
  }
  throw new Error('timeout waiting for ' + label);
}

async function rpcPost(url, payload, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { /* non-json */ }
  return { status: res.status, headers: res.headers, json, text };
}

function parseToolPayload(rpcResp) {
  const content = rpcResp && rpcResp.json && rpcResp.json.result && rpcResp.json.result.content;
  const text = Array.isArray(content) && content[0] && content[0].text;
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}

const relay = spawn(process.execPath, [path.join(ROOT, 'relay', 'server.mjs')], {
  env: {
    ...process.env,
    GB_PORT: String(RELAY_PORT),
    GB_REMOTE_PORT: String(REMOTE_MCP_PORT),
    GB_STATE_DIR: STATE_DIR,
    GB_WORKSPACE_DIR: WORKSPACE_DIR,
    GB_MIN_INTERVAL_MS: '50',
    GB_JITTER_MS: '0',
    GB_DAILY_LIMIT: '50',
    GB_TIMEOUT_MS: '10000',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});

try {
  await waitFor(async () => (await fetch(RELAY_BASE + '/status')).ok, 8000, 'relay start');
  console.log('relay started on port ' + RELAY_PORT + ' (state=' + STATE_DIR + ')');

  // =========================================================================
  // 1. Web UI Dashboard (GET /)
  // =========================================================================
  const uiRes = await fetch(RELAY_BASE + '/');
  const uiContentType = uiRes.headers.get('content-type') || '';
  const uiHtml = await uiRes.text();
  check(
    uiRes.status === 200 &&
    uiContentType.toLowerCase().includes('text/html') &&
    uiHtml.includes('Gemini Bridge') &&
    !uiHtml.includes('ui.html missing'),
    'GET / returns 200 text/html with Web UI dashboard',
    { status: uiRes.status, contentType: uiContentType, len: uiHtml.length },
  );

  // =========================================================================
  // 2. GET /config & POST /config hot-update reflected in /status
  // =========================================================================
  const cfgBeforeRes = await fetch(RELAY_BASE + '/config');
  const cfgBefore = await cfgBeforeRes.json();
  check(
    cfgBeforeRes.status === 200 && cfgBefore.ok === true && cfgBefore.data.remoteMcpPort === REMOTE_MCP_PORT,
    'GET /config returns current settings',
    cfgBefore,
  );

  const cfgPatchRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      defaultPromptPrefix: '@workspace',
      dailyLimit: 77,
      minIntervalMs: 1200,
      workspaceDir: WORKSPACE_DIR,
    }),
  });
  const cfgPatch = await cfgPatchRes.json();
  check(
    cfgPatchRes.status === 200 &&
    cfgPatch.ok === true &&
    cfgPatch.data.defaultPromptPrefix === '@workspace' &&
    cfgPatch.data.dailyLimit === 77 &&
    cfgPatch.data.minIntervalMs === 1200 &&
    samePath(cfgPatch.data.workspaceDir, WORKSPACE_DIR),
    'POST /config hot-updates defaultPromptPrefix, dailyLimit, minIntervalMs, workspaceDir',
    cfgPatch,
  );

  const statusAfterCfg = await (await fetch(RELAY_BASE + '/status')).json();
  check(
    statusAfterCfg.ok === true &&
    /^0\.5\./.test(String(statusAfterCfg.data.version || '')) &&
    statusAfterCfg.data.defaultPromptPrefix === '@workspace' &&
    statusAfterCfg.data.dailyLimit === 77 &&
    statusAfterCfg.data.minIntervalMs === 1200 &&
    samePath(statusAfterCfg.data.workspaceDir, WORKSPACE_DIR),
    'GET /status reflects hot-updated config values',
    statusAfterCfg.data,
  );

  // =========================================================================
  // 3. Built-in Workspace MCP lifecycle: start & status
  // =========================================================================
  const startRes = await fetch(RELAY_BASE + '/remote-mcp/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const startJson = await startRes.json();
  check(
    startRes.status === 200 && startJson.ok === true && startJson.data.running === true,
    'POST /remote-mcp/start starts Workspace MCP server on port ' + REMOTE_MCP_PORT,
    { status: startRes.status, startJson },
  );

  const rmStatusRes = await fetch(RELAY_BASE + '/remote-mcp/status');
  const rmStatus = await rmStatusRes.json();
  const rm = rmStatus.data || {};
  check(
    rmStatusRes.status === 200 &&
    rmStatus.ok === true &&
    rm.running === true &&
    typeof rm.token === 'string' && rm.token.length >= 16 &&
    rm.port === REMOTE_MCP_PORT &&
    rm.endpointUrl === REMOTE_BASE + '/mcp' &&
    rm.secretPathUrl === REMOTE_BASE + '/s/' + rm.token + '/mcp' &&
    typeof rm.cloudflaredCmd === 'string' && rm.cloudflaredCmd.includes('cloudflared') && rm.cloudflaredCmd.includes(String(REMOTE_MCP_PORT)),
    'GET /remote-mcp/status returns running=true, token, endpointUrl, secretPathUrl, cloudflaredCmd',
    rm,
  );

  // Health endpoint check (must not leak token)
  const healthRes = await fetch(REMOTE_BASE + '/health');
  const healthText = await healthRes.text();
  const healthJson = JSON.parse(healthText);
  check(
    healthRes.status === 200 &&
    healthJson.ok === true &&
    healthJson.version === '0.5.1' &&
    healthJson.authEnabled === true &&
    samePath(healthJson.activeWorkspace, WORKSPACE_DIR) &&
    !healthText.includes(rm.token),
    'GET /health returns 200 metadata without leaking token',
    healthJson,
  );

  // =========================================================================
  // 4. Auth checks (401 on missing/wrong token) & CORS OPTIONS
  // =========================================================================
  const optRes = await fetch(rm.endpointUrl, { method: 'OPTIONS' });
  check(
    optRes.status === 204 && optRes.headers.get('access-control-allow-origin') === '*',
    'OPTIONS /mcp returns 204 with CORS headers',
    { status: optRes.status, acao: optRes.headers.get('access-control-allow-origin') },
  );

  const unauthMissing = await rpcPost(rm.endpointUrl, { jsonrpc: '2.0', id: 1, method: 'ping' });
  check(unauthMissing.status === 401, 'POST /mcp without token returns 401', unauthMissing.status);

  const unauthWrong = await rpcPost(
    rm.endpointUrl,
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { Authorization: 'Bearer wrong-token-12345' },
  );
  check(unauthWrong.status === 401, 'POST /mcp with wrong Bearer token returns 401', unauthWrong.status);

  const unauthSecretPath = await rpcPost(
    REMOTE_BASE + '/s/wrong-secret-token/mcp',
    { jsonrpc: '2.0', id: 1, method: 'ping' },
  );
  check(unauthSecretPath.status === 401, 'POST /s/<wrong>/mcp returns 401', unauthSecretPath.status);

  // =========================================================================
  // 5. Authorized initialize & tools/list on BOTH Bearer /mcp AND secret path
  // =========================================================================
  const authHeaders = { Authorization: 'Bearer ' + rm.token };
  const expectedToolNames = ['list_dir', 'search_files', 'read_file', 'write_file', 'edit_file', 'run_command', 'list_projects'];

  // 5a. Bearer token endpoint
  const initBearer = await rpcPost(rm.endpointUrl, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'qa-bearer', version: '1.0' } },
  }, authHeaders);
  const bearerSessionId = initBearer.headers.get('mcp-session-id');
  check(
    initBearer.status === 200 &&
    initBearer.json && initBearer.json.result &&
    initBearer.json.result.protocolVersion === '2024-11-05' &&
    initBearer.json.result.serverInfo && initBearer.json.result.serverInfo.name === 'gemini-bridge-workspace-mcp' &&
    typeof bearerSessionId === 'string' && bearerSessionId.length > 0,
    'Bearer POST /mcp initialize succeeds and returns Mcp-Session-Id',
    { status: initBearer.status, sessionId: bearerSessionId, result: initBearer.json && initBearer.json.result },
  );

  const notifRes = await rpcPost(rm.endpointUrl, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  }, { ...authHeaders, 'Mcp-Session-Id': bearerSessionId });
  check(notifRes.status === 202 || notifRes.status === 200, 'notifications/initialized accepted', notifRes.status);

  const listBearer = await rpcPost(rm.endpointUrl, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {},
  }, { ...authHeaders, 'Mcp-Session-Id': bearerSessionId });
  const bearerTools = (listBearer.json && listBearer.json.result && Array.isArray(listBearer.json.result.tools))
    ? listBearer.json.result.tools.map((t) => t.name)
    : [];
  check(
    listBearer.status === 200 &&
    expectedToolNames.every((n) => bearerTools.includes(n)) &&
    bearerTools.length === 7,
    'Bearer POST /mcp tools/list returns all 7 workspace tools',
    bearerTools,
  );

  // 5b. Secret path endpoint (/s/<token>/mcp) without Authorization header
  const initSecret = await rpcPost(rm.secretPathUrl, {
    jsonrpc: '2.0',
    id: 10,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'qa-secret', version: '1.0' } },
  });
  const secretSessionId = initSecret.headers.get('mcp-session-id');
  check(
    initSecret.status === 200 &&
    initSecret.json && initSecret.json.result &&
    initSecret.json.result.protocolVersion === '2024-11-05' &&
    typeof secretSessionId === 'string' && secretSessionId.length > 0,
    'Secret path POST /s/<token>/mcp initialize succeeds',
    { status: initSecret.status, sessionId: secretSessionId },
  );

  const listSecret = await rpcPost(rm.secretPathUrl, {
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/list',
    params: {},
  }, { 'Mcp-Session-Id': secretSessionId });
  const secretTools = (listSecret.json && listSecret.json.result && Array.isArray(listSecret.json.result.tools))
    ? listSecret.json.result.tools.map((t) => t.name)
    : [];
  check(
    listSecret.status === 200 &&
    expectedToolNames.every((n) => secretTools.includes(n)) &&
    secretTools.length === 7,
    'Secret path POST /s/<token>/mcp tools/list returns all 7 workspace tools',
    secretTools,
  );

  let nextRpcId = 20;
  async function callTool(name, args, useSecretPath = false) {
    const url = useSecretPath ? rm.secretPathUrl : rm.endpointUrl;
    const hdrs = useSecretPath
      ? { 'Mcp-Session-Id': secretSessionId }
      : { ...authHeaders, 'Mcp-Session-Id': bearerSessionId };
    const resp = await rpcPost(url, {
      jsonrpc: '2.0',
      id: nextRpcId++,
      method: 'tools/call',
      params: { name, arguments: args },
    }, hdrs);
    return {
      resp,
      isError: !!(resp.json && resp.json.result && resp.json.result.isError),
      payload: parseToolPayload(resp),
    };
  }

  // =========================================================================
  // 6. End-to-end tool calls inside workspace
  // =========================================================================
  // 6a. write_file
  const wf = await callTool('write_file', {
    path: 'src/demo.txt',
    content: 'line one\nhello original world\nline three\n',
  });
  check(
    !wf.isError && wf.payload && wf.payload.ok === true &&
    fs.existsSync(path.join(WORKSPACE_DIR, 'src', 'demo.txt')),
    'write_file creates nested file inside workspace',
    wf.payload,
  );

  // 6b. read_file
  const rf = await callTool('read_file', { path: 'src/demo.txt', startLine: 1, endLine: 3 });
  check(
    !rf.isError && rf.payload && rf.payload.ok === true &&
    typeof rf.payload.content === 'string' &&
    rf.payload.content.includes('2: hello original world'),
    'read_file returns numbered lines from written file',
    rf.payload,
  );

  // 6c. edit_file
  const ef = await callTool('edit_file', {
    path: 'src/demo.txt',
    target: 'hello original world',
    replacement: 'hello edited_v040 world',
  }, true); // also exercise secret-path for a tool call
  check(
    !ef.isError && ef.payload && ef.payload.ok === true && ef.payload.matchCount === 1,
    'edit_file replaces exact target text and returns matchCount=1',
    ef.payload,
  );

  // 6d. search_files
  const sf = await callTool('search_files', { pattern: 'edited_v040' });
  check(
    !sf.isError && sf.payload && sf.payload.ok === true &&
    sf.payload.count >= 1 &&
    sf.payload.matches.some((m) => m.path === 'src/demo.txt' && m.line === 2 && m.text.includes('edited_v040')),
    'search_files finds edited text in src/demo.txt',
    sf.payload,
  );

  // 6e. list_dir
  const ld = await callTool('list_dir', { path: '.', depth: 3 });
  check(
    !ld.isError && ld.payload && ld.payload.ok === true &&
    Array.isArray(ld.payload.entries) &&
    ld.payload.entries.some((e) => e.path === 'src' && e.type === 'dir') &&
    ld.payload.entries.some((e) => e.path === 'src/demo.txt' && e.type === 'file'),
    'list_dir lists workspace directories and files',
    ld.payload,
  );

  // 6f. run_command
  const rc = await callTool('run_command', { command: 'echo REMOTE_MCP_OK' });
  check(
    !rc.isError && rc.payload && rc.payload.ok === true &&
    rc.payload.exitCode === 0 &&
    String(rc.payload.stdout || '').includes('REMOTE_MCP_OK') &&
    samePath(rc.payload.cwd, WORKSPACE_DIR),
    'run_command executes inside workspace and captures stdout',
    rc.payload,
  );

  // =========================================================================
  // 7. Sandbox security: path traversal & outside absolute path rejected
  // =========================================================================
  const escReadRel = await callTool('read_file', { path: '../escape.txt' });
  check(
    escReadRel.isError === true &&
    escReadRel.payload && escReadRel.payload.error && escReadRel.payload.error.code === 'PATH_OUTSIDE_WORKSPACE',
    'read_file rejects ../escape.txt with PATH_OUTSIDE_WORKSPACE (isError: true)',
    escReadRel.payload,
  );

  const escWriteRel = await callTool('write_file', { path: '../escape.txt', content: 'pwned' });
  check(
    escWriteRel.isError === true &&
    escWriteRel.payload && escWriteRel.payload.error && escWriteRel.payload.error.code === 'PATH_OUTSIDE_WORKSPACE' &&
    !fs.existsSync(path.resolve(WORKSPACE_DIR, '../escape.txt')),
    'write_file rejects ../escape.txt with PATH_OUTSIDE_WORKSPACE (isError: true)',
    escWriteRel.payload,
  );

  const escReadAbs = await callTool('read_file', { path: OUTSIDE_SECRET_FILE });
  check(
    escReadAbs.isError === true &&
    escReadAbs.payload && escReadAbs.payload.error && escReadAbs.payload.error.code === 'PATH_OUTSIDE_WORKSPACE',
    'read_file rejects outside absolute path with PATH_OUTSIDE_WORKSPACE (isError: true)',
    escReadAbs.payload,
  );

  const escWriteAbs = await callTool('write_file', { path: path.join(OUTSIDE_DIR, 'blocked.txt'), content: 'nope' });
  check(
    escWriteAbs.isError === true &&
    escWriteAbs.payload && escWriteAbs.payload.error && escWriteAbs.payload.error.code === 'PATH_OUTSIDE_WORKSPACE' &&
    !fs.existsSync(path.join(OUTSIDE_DIR, 'blocked.txt')),
    'write_file rejects outside absolute path with PATH_OUTSIDE_WORKSPACE (isError: true)',
    escWriteAbs.payload,
  );

  // =========================================================================
  // 8. Dynamic worktree lock via <stateDir>/state.json
  // =========================================================================
  const stateFile = path.join(STATE_DIR, 'state.json');
  let stateObj = {};
  try {
    if (fs.existsSync(stateFile)) {
      stateObj = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    }
  } catch (_) {
    stateObj = {};
  }
  const runningTask = {
    taskId: 'task-worktree-lock-test',
    workerId: 'worker-wt-1',
    status: 'running',
    worktree: WORKTREE_DIR,
    createdAt: Date.now(),
    startedAt: Date.now(),
  };
  if (Array.isArray(stateObj.tasks)) {
    stateObj.tasks.push(runningTask);
  } else if (stateObj.tasks && typeof stateObj.tasks === 'object') {
    stateObj.tasks[runningTask.taskId] = runningTask;
  } else {
    stateObj.tasks = [runningTask];
  }
  fs.writeFileSync(stateFile, JSON.stringify(stateObj, null, 2), 'utf8');

  const healthLocked = await (await fetch(REMOTE_BASE + '/health')).json();
  check(
    healthLocked.ok === true && samePath(healthLocked.activeWorkspace, WORKTREE_DIR),
    'GET /health reflects dynamically locked active task worktree',
    healthLocked,
  );

  const wtWrite = await callTool('write_file', {
    path: 'worktree-only.txt',
    content: 'isolated inside worktree\n',
  });
  check(
    !wtWrite.isError && wtWrite.payload && wtWrite.payload.ok === true &&
    fs.existsSync(path.join(WORKTREE_DIR, 'worktree-only.txt')) &&
    !fs.existsSync(path.join(WORKSPACE_DIR, 'worktree-only.txt')),
    'write_file operates inside active task worktree (not default workspace)',
    wtWrite.payload,
  );

  const wtList = await callTool('list_dir', { path: '.', depth: 2 });
  check(
    !wtList.isError && wtList.payload && wtList.payload.ok === true &&
    samePath(wtList.payload.workspaceRoot, WORKTREE_DIR) &&
    wtList.payload.entries.some((e) => e.path === 'worktree-only.txt') &&
    !wtList.payload.entries.some((e) => e.path === 'src/demo.txt'),
    'list_dir operates inside active task worktree (not default workspace)',
    wtList.payload,
  );

  const wtEscapeToDefaultWs = await callTool('read_file', { path: path.join(WORKSPACE_DIR, 'src', 'demo.txt') });
  check(
    wtEscapeToDefaultWs.isError === true &&
    wtEscapeToDefaultWs.payload && wtEscapeToDefaultWs.payload.error && wtEscapeToDefaultWs.payload.error.code === 'PATH_OUTSIDE_WORKSPACE',
    'While locked to worktree, reading default workspace file is rejected with PATH_OUTSIDE_WORKSPACE',
    wtEscapeToDefaultWs.payload,
  );

  // =========================================================================
  // 9. POST /remote-mcp/stop stops child process cleanly
  // =========================================================================
  const stopRes = await fetch(RELAY_BASE + '/remote-mcp/stop', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const stopJson = await stopRes.json();
  check(
    stopRes.status === 200 && stopJson.ok === true && stopJson.data.running === false,
    'POST /remote-mcp/stop stops Workspace MCP cleanly',
    stopJson,
  );

  const statusStopped = await (await fetch(RELAY_BASE + '/remote-mcp/status')).json();
  check(
    statusStopped.ok === true && statusStopped.data.running === false && statusStopped.data.pid === null &&
    statusStopped.data.tunnel && statusStopped.data.tunnel.running === false && statusStopped.data.tunnel.mode === 'quick',
    'GET /remote-mcp/status reports running=false and default quick tunnel mode after stop',
    statusStopped.data,
  );

  // 9b. Pro Named Tunnel config (tunnelToken is write-only masked in GET /config; tunnelPublicUrl computes permanent URL)
  const tunCfgRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tunnelToken: 'secret-cf-token-xyz', tunnelPublicUrl: 'https://mcp.example.com/' }),
  });
  const tunCfgJson = await tunCfgRes.json();
  check(
    tunCfgRes.status === 200 && tunCfgJson.ok === true &&
    tunCfgJson.data.hasTunnelToken === true &&
    !('tunnelToken' in tunCfgJson.data) &&
    tunCfgJson.data.tunnelPublicUrl === 'https://mcp.example.com',
    'POST /config saves tunnelToken as write-only (masked) and normalizes tunnelPublicUrl',
    tunCfgJson.data,
  );

  const tunStatus = await (await fetch(RELAY_BASE + '/remote-mcp/status')).json();
  check(
    tunStatus.ok === true && tunStatus.data.tunnel &&
    tunStatus.data.tunnel.mode === 'named' &&
    tunStatus.data.tunnel.hasTunnelToken === true &&
    tunStatus.data.tunnel.publicSecretMcpUrl === `https://mcp.example.com/s/${tunStatus.data.token}/mcp`,
    'GET /remote-mcp/status switches to named mode and exposes permanent publicSecretMcpUrl',
    tunStatus.data.tunnel,
  );

  // Invalid tunnelPublicUrl rejected with 400
  const badTunRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tunnelPublicUrl: 'not-a-valid-url' }),
  });
  check(badTunRes.status === 400, 'Invalid tunnelPublicUrl rejected with 400', badTunRes.status);

  // Clear tunnelToken reverts back to quick mode
  const clrTunRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tunnelToken: '', tunnelPublicUrl: '' }),
  });
  const clrTunJson = await clrTunRes.json();
  check(
    clrTunRes.status === 200 && clrTunJson.data.hasTunnelToken === false && clrTunJson.data.tunnelPublicUrl === '',
    'Clearing tunnelToken reverts cleanly to Quick Tunnel mode',
    clrTunJson.data,
  );

  let healthReachableAfterStop = true;
  try {
    await fetch(REMOTE_BASE + '/health');
  } catch (_) {
    healthReachableAfterStop = false;
  }
  check(!healthReachableAfterStop, 'Stopped Workspace MCP port ' + REMOTE_MCP_PORT + ' is no longer reachable');

  console.log('\nRemote MCP test ' + (process.exitCode ? 'FAILED' : 'PASSED') + ' (' + passed + ' checks)');
} catch (e) {
  console.error('TEST ERROR:', e);
  process.exitCode = 1;
} finally {
  try {
    await fetch(RELAY_BASE + '/remote-mcp/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  } catch (_) { /* ignore */ }
  try { relay.kill(); } catch (_) { /* ignore */ }
  await sleep(250);
  for (const dir of [STATE_DIR, WORKSPACE_DIR, WORKTREE_DIR, OUTSIDE_DIR]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  process.exit(process.exitCode || 0);
}
