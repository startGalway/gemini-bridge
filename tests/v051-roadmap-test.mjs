// Gemini Bridge v0.5.1 Roadmap End-to-End Integration Test Suite (P0 + P1 + P2).
// Uses strictly isolated ports (18780..18785) and temporary directories (never touches 8765 or 8767).
//
// Covers:
// 1. P0 Security:
//    - Loopback Relay HTTP Origin & Sec-Fetch-Site guard (403 FORBIDDEN_ORIGIN)
//    - Loopback Relay strict Content-Type CSRF guard (415 INVALID_CONTENT_TYPE)
//    - WebSocket /ws Upgrade Origin guard (403 vs 101 for chrome-extension:// & no-Origin)
//    - Public Tunnel OAuth /oauth/authorize Workspace Owner Token check (403 without/wrong, 302 with valid)
//    - Unauthenticated proxied GET /health host-path scrubbing vs direct loopback GET /health
// 2. P1 Multi-Session Pool, Cross-Provider Auto-Failover & Real-Time Streaming Progress:
//    - Simultaneous multi-profile extension WebSockets (ext-a gemini + ext-b chatgpt) without kicking
//    - session.providers dynamic update event
//    - RATE_LIMITED auto-failover from gemini (ext-a) -> chatgpt (ext-b) with failoverHistory
//    - Live task.progress updates across GET /tasks/:id, GET /tasks/:id/stream (SSE), and MCP notifications/progress
// 3. P1 Worktree Lifecycle API & P2 Local /v1 OpenAI + Anthropic Compatible Gateway:
//    - POST /tasks (repo + createWorktree: true), GET /worktrees, GET /worktrees/:id/diff,
//      POST /worktrees/:id/merge, DELETE /worktrees/:id
//    - GET /v1/models, POST /v1/chat/completions (JSON + stream: true SSE + multi-turn workerId reuse),
//      POST /v1/messages (JSON + stream: true SSE)
// 4. P1/P2 CLI, Host Plugin Installer, Extension ZIP Packer, Browser Launcher & Source Invariants:
//    - scripts/cli.mjs plugin install & uninstall (--target-home <tmpHome> --json)
//    - scripts/cli.mjs pack-extension (--out <tmpZip>) + ZIP magic bytes & embedded relay-defaults.json (8765)
//    - scripts/cli.mjs launch-browser --dry-run --json (--load-extension present, --remote-debugging-port absent)
//    - 6-provider manifest/content/background checks, fenced code blocks, Deep Research plan-card, /probe health,
//      zero-dep package.json, and .github/workflows/ci.yml matrix check.

import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const RELAY_PORT = 18780;
const REMOTE_MCP_PORT = 18781;
const RELAY_BASE = 'http://127.0.0.1:' + RELAY_PORT;
const REMOTE_BASE = 'http://127.0.0.1:' + REMOTE_MCP_PORT;

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-v051-roadmap-'));
const STATE_DIR = path.join(TMP_ROOT, 'state');
const WORKSPACE_DIR = path.join(TMP_ROOT, 'workspace');
const TEMP_REPO_DIR = path.join(TMP_ROOT, 'git-repo');
const TMP_HOME_DIR = path.join(TMP_ROOT, 'home');
const TMP_ZIP_PATH = path.join(TMP_ROOT, 'gemini-bridge-ext-test.zip');

fs.mkdirSync(STATE_DIR, { recursive: true });
fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
fs.mkdirSync(TEMP_REPO_DIR, { recursive: true });
fs.mkdirSync(TMP_HOME_DIR, { recursive: true });
fs.writeFileSync(path.join(WORKSPACE_DIR, 'README.md'), '# Roadmap Test Workspace\n', 'utf8');

const RELAY_DEFAULTS_FILE = path.join(ROOT, 'extension', 'relay-defaults.json');
const ORIGINAL_RELAY_DEFAULTS = fs.existsSync(RELAY_DEFAULTS_FILE)
  ? fs.readFileSync(RELAY_DEFAULTS_FILE, 'utf8')
  : '{ "relayUrl": "ws://127.0.0.1:8765/ws" }\n';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;

function check(cond, name, extra) {
  if (cond) {
    passed++;
    console.log('  PASS  ' + name);
  } else {
    console.error('  FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 800) : ''));
    process.exitCode = 1;
  }
}

function samePath(a, b) {
  if (!a || !b) return false;
  try {
    const ra = fs.realpathSync(path.resolve(String(a)));
    const rb = fs.realpathSync(path.resolve(String(b)));
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch (_) {
    const na = path.resolve(String(a));
    const nb = path.resolve(String(b));
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
  }
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (_) { /* retry */ }
    await sleep(60);
  }
  throw new Error('timeout waiting for ' + label);
}

async function runCmd(bin, args, opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: opts.cwd || ROOT,
      env: { ...process.env, ...(opts.env || {}) },
      timeout: opts.timeout || 20000,
      windowsHide: true,
    });
    return { exitCode: 0, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (e) {
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout || ''),
      stderr: String(e.stderr || e.message || ''),
    };
  }
}

function rawWsUpgrade({ port, pathName = '/ws?role=extension', origin }) {
  return new Promise((resolve, reject) => {
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
    };
    if (origin !== undefined) headers.Origin = origin;

    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: pathName,
      headers,
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('rawWsUpgrade timeout'));
    }, 5000);

    req.on('upgrade', (res, socket) => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ upgraded: true, statusCode: res.statusCode || 101 });
    });
    req.on('response', (res) => {
      clearTimeout(timer);
      res.resume();
      resolve({ upgraded: false, statusCode: res.statusCode || 0 });
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

function readZipEntries(buf) {
  const entries = new Map();
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries && ptr + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');

    if (localHeaderOffset + 30 <= buf.length && buf.readUInt32LE(localHeaderOffset) === 0x04034b50) {
      const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const compData = buf.slice(dataStart, dataStart + compSize);
      let content = null;
      if (method === 0) content = compData;
      else if (method === 8) content = zlib.inflateRawSync(compData);
      entries.set(name, { method, compSize, content });
    }
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

class McpStdioClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.buffer = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (_) { continue; }
        if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        } else if (msg && msg.method) {
          this.notifications.push(msg);
        }
      }
    });
    child.stderr.resume();
  }

  request(method, params, timeoutMs = 20000) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('MCP request timeout: ' + method));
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

const relay = spawn(process.execPath, [path.join(ROOT, 'relay', 'server.mjs')], {
  env: {
    ...process.env,
    GB_PORT: String(RELAY_PORT),
    GB_STATE_DIR: STATE_DIR,
    GB_MIN_INTERVAL_MS: '15',
    GB_JITTER_MS: '0',
    GB_DAILY_LIMIT: '200',
    GB_TIMEOUT_MS: '20000',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});

let wsA = null;
let wsB = null;
let mcpProc = null;

try {
  await waitFor(async () => (await fetch(RELAY_BASE + '/status')).ok, 8000, 'relay start');
  console.log('relay v0.5.1 started on isolated port ' + RELAY_PORT);

  // =========================================================================
  // 1. P0 Security: Loopback Relay Origin, CSRF Content-Type & WS Upgrade Guard
  // =========================================================================
  console.log('\n--- 1. P0 Security ---');

  // 1a. Cross-origin HTTP requests rejected with 403 FORBIDDEN_ORIGIN
  const evilOriginRes = await fetch(RELAY_BASE + '/status', {
    headers: { Origin: 'https://evil.example' },
  });
  const evilOriginJson = await evilOriginRes.json();
  check(
    evilOriginRes.status === 403 &&
    evilOriginJson.ok === false &&
    evilOriginJson.error &&
    evilOriginJson.error.code === 'FORBIDDEN_ORIGIN',
    'Relay rejects Origin: https://evil.example with 403 FORBIDDEN_ORIGIN',
    { status: evilOriginRes.status, evilOriginJson },
  );

  const otherPortOriginRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: {
      Origin: 'http://localhost:3000',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ mcpReadOnly: false }),
  });
  const otherPortOriginJson = await otherPortOriginRes.json();
  check(
    otherPortOriginRes.status === 403 &&
    otherPortOriginJson.ok === false &&
    otherPortOriginJson.error &&
    otherPortOriginJson.error.code === 'FORBIDDEN_ORIGIN',
    'Relay rejects cross-port Origin: http://localhost:3000 with 403 FORBIDDEN_ORIGIN',
    { status: otherPortOriginRes.status, otherPortOriginJson },
  );

  const crossSiteFetchRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: {
      'Sec-Fetch-Site': 'cross-site',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ mcpReadOnly: false }),
  });
  const crossSiteFetchJson = await crossSiteFetchRes.json();
  check(
    crossSiteFetchRes.status === 403 &&
    crossSiteFetchJson.ok === false &&
    crossSiteFetchJson.error &&
    crossSiteFetchJson.error.code === 'FORBIDDEN_ORIGIN',
    'Relay rejects Sec-Fetch-Site: cross-site without extension Origin with 403 FORBIDDEN_ORIGIN',
    { status: crossSiteFetchRes.status, crossSiteFetchJson },
  );

  // Allowed Origins: chrome-extension:// and same-port loopback
  const extOriginRes = await fetch(RELAY_BASE + '/status', {
    headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' },
  });
  check(
    extOriginRes.status === 200,
    'Relay allows Origin: chrome-extension://<id>',
    extOriginRes.status,
  );

  const sameOriginRes = await fetch(RELAY_BASE + '/status', {
    headers: { Origin: 'http://127.0.0.1:' + RELAY_PORT },
  });
  check(
    sameOriginRes.status === 200,
    'Relay allows same-origin http://127.0.0.1:' + RELAY_PORT,
    sameOriginRes.status,
  );

  // 1b. Simple-request CSRF Content-Type guard (text/plain & form-urlencoded -> 415 INVALID_CONTENT_TYPE)
  const textPlainRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ mcpReadOnly: false }),
  });
  const textPlainJson = await textPlainRes.json();
  check(
    textPlainRes.status === 415 &&
    textPlainJson.ok === false &&
    textPlainJson.error &&
    textPlainJson.error.code === 'INVALID_CONTENT_TYPE',
    'Relay rejects POST /config with Content-Type: text/plain with 415 INVALID_CONTENT_TYPE',
    { status: textPlainRes.status, textPlainJson },
  );

  const formCsrfRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'mcpReadOnly=false',
  });
  const formCsrfJson = await formCsrfRes.json();
  check(
    formCsrfRes.status === 415 &&
    formCsrfJson.ok === false &&
    formCsrfJson.error &&
    formCsrfJson.error.code === 'INVALID_CONTENT_TYPE',
    'Relay rejects POST /config with Content-Type: application/x-www-form-urlencoded with 415 INVALID_CONTENT_TYPE',
    { status: formCsrfRes.status, formCsrfJson },
  );

  // 1c. WebSocket /ws Upgrade Origin guard
  const wsEvil = await rawWsUpgrade({ port: RELAY_PORT, origin: 'https://evil.example' });
  check(
    wsEvil.upgraded === false && wsEvil.statusCode === 403,
    'WebSocket /ws upgrade rejects Origin: https://evil.example with 403',
    wsEvil,
  );

  const wsOtherLocal = await rawWsUpgrade({ port: RELAY_PORT, origin: 'http://localhost:3000' });
  check(
    wsOtherLocal.upgraded === false && wsOtherLocal.statusCode === 403,
    'WebSocket /ws upgrade rejects Origin: http://localhost:3000 with 403',
    wsOtherLocal,
  );

  const wsChromeExt = await rawWsUpgrade({
    port: RELAY_PORT,
    origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
  });
  check(
    wsChromeExt.upgraded === true && wsChromeExt.statusCode === 101,
    'WebSocket /ws upgrade allows Origin: chrome-extension://<id> (101)',
    wsChromeExt,
  );

  const wsNoOrigin = await rawWsUpgrade({ port: RELAY_PORT });
  check(
    wsNoOrigin.upgraded === true && wsNoOrigin.statusCode === 101,
    'WebSocket /ws upgrade allows no-Origin Node client (101)',
    wsNoOrigin,
  );

  // 1d. Workspace MCP OAuth /oauth/authorize Tunnel Owner Token & /health Path Scrubbing
  const rmStartRes = await fetch(RELAY_BASE + '/remote-mcp/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ port: REMOTE_MCP_PORT, workspace: WORKSPACE_DIR }),
  });
  const rmStartJson = await rmStartRes.json();
  const rmStatusJson = await (await fetch(RELAY_BASE + '/remote-mcp/status')).json();
  const ownerToken = rmStatusJson && rmStatusJson.data && rmStatusJson.data.token;
  check(
    rmStartRes.status === 200 &&
    rmStartJson.ok === true &&
    typeof ownerToken === 'string' &&
    ownerToken.length >= 16,
    'Workspace MCP started on isolated port ' + REMOTE_MCP_PORT + ' with owner token',
    { status: rmStartRes.status, running: rmStartJson && rmStartJson.data && rmStartJson.data.running },
  );

  const tunnelHeaders = {
    'X-Forwarded-Proto': 'https',
    'X-Forwarded-Host': 'demo.trycloudflare.com',
  };

  const directHealth = await (await fetch(REMOTE_BASE + '/health')).json();
  const proxiedHealth = await (await fetch(REMOTE_BASE + '/health', { headers: tunnelHeaders })).json();
  check(
    directHealth.ok === true &&
    directHealth.version === '0.5.1' &&
    samePath(directHealth.activeWorkspace, WORKSPACE_DIR) &&
    proxiedHealth.ok === true &&
    proxiedHealth.version === '0.5.1' &&
    proxiedHealth.activeWorkspace === undefined &&
    proxiedHealth.activeWorktree === undefined,
    'Direct loopback GET /health includes activeWorkspace while unauthenticated proxied GET /health omits host paths',
    { directHealth, proxiedHealth },
  );

  // Register OAuth client via tunnel headers
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const regRes = await fetch(REMOTE_BASE + '/oauth/register', {
    method: 'POST',
    headers: { ...tunnelHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Tunnel Security Test Client',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const regJson = await regRes.json();
  const clientId = regJson.client_id;

  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const oauthState = 'st-' + crypto.randomBytes(4).toString('hex');

  async function fetchProxiedAuthForm() {
    const u = new URL(REMOTE_BASE + '/oauth/authorize');
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', oauthState);
    u.searchParams.set('code_challenge', codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    const r = await fetch(u.toString(), { headers: tunnelHeaders });
    const html = await r.text();
    const m = html.match(/name="nonce"\s+value="([^"]+)"/i) || html.match(/value="([^"]+)"\s+name="nonce"/i);
    return { status: r.status, html, nonce: m ? m[1] : '' };
  }

  const form1 = await fetchProxiedAuthForm();
  check(
    form1.status === 200 &&
    form1.nonce.length >= 12 &&
    form1.html.includes('name="owner_token"'),
    'Proxied GET /oauth/authorize renders owner_token input and CSRF nonce',
    { status: form1.status, hasOwnerInput: form1.html.includes('name="owner_token"') },
  );

  // Approve WITHOUT owner_token over tunnel -> 403
  const missingOwnerRes = await fetch(REMOTE_BASE + '/oauth/authorize', {
    method: 'POST',
    headers: { ...tunnelHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      nonce: form1.nonce,
      client_id: clientId,
      redirect_uri: redirectUri,
      decision: 'approve',
    }).toString(),
    redirect: 'manual',
  });
  check(
    missingOwnerRes.status === 403 && !missingOwnerRes.headers.get('location'),
    'Proxied POST /oauth/authorize WITHOUT owner_token returns 403 and issues no code',
    { status: missingOwnerRes.status, location: missingOwnerRes.headers.get('location') },
  );

  // Approve WITH WRONG owner_token over tunnel -> 403
  const form2 = await fetchProxiedAuthForm();
  const wrongOwnerRes = await fetch(REMOTE_BASE + '/oauth/authorize', {
    method: 'POST',
    headers: { ...tunnelHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      nonce: form2.nonce,
      client_id: clientId,
      redirect_uri: redirectUri,
      decision: 'approve',
      owner_token: 'wrong-owner-token-999',
    }).toString(),
    redirect: 'manual',
  });
  check(
    wrongOwnerRes.status === 403 && !wrongOwnerRes.headers.get('location'),
    'Proxied POST /oauth/authorize with WRONG owner_token returns 403 and issues no code',
    { status: wrongOwnerRes.status, location: wrongOwnerRes.headers.get('location') },
  );

  // Approve WITH VALID owner_token over tunnel -> 302 with code
  const form3 = await fetchProxiedAuthForm();
  const validOwnerRes = await fetch(REMOTE_BASE + '/oauth/authorize', {
    method: 'POST',
    headers: { ...tunnelHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      nonce: form3.nonce,
      client_id: clientId,
      redirect_uri: redirectUri,
      decision: 'approve',
      owner_token: ownerToken,
    }).toString(),
    redirect: 'manual',
  });
  const redirectLoc = validOwnerRes.headers.get('location') || '';
  let issuedCode = '';
  try {
    issuedCode = new URL(redirectLoc).searchParams.get('code') || '';
  } catch (_) { /* ignore */ }
  check(
    validOwnerRes.status === 302 &&
    redirectLoc.startsWith(redirectUri) &&
    issuedCode.length >= 16,
    'Proxied POST /oauth/authorize WITH valid owner_token returns 302 redirect with authorization code',
    { status: validOwnerRes.status, redirectLoc },
  );

  await fetch(RELAY_BASE + '/remote-mcp/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });

  // =========================================================================
  // 2. P1 Multi-Session Pool, Cross-Provider Failover & Streaming Progress
  // =========================================================================
  console.log('\n--- 2. P1 Multi-Session Pool, Failover & Streaming Progress ---');

  const extAReceived = [];
  const extBReceived = [];

  wsA = new WebSocket('ws://127.0.0.1:' + RELAY_PORT + '/ws?role=extension');
  await new Promise((resolve, reject) => { wsA.onopen = resolve; wsA.onerror = () => reject(new Error('wsA error')); });
  wsA.send(JSON.stringify({
    type: 'hello',
    role: 'extension',
    version: '0.5.1',
    sessionId: 'gb-ext-a111',
    availableProviders: ['gemini'],
    ua: 'mock-browser-profile-A',
  }));

  wsB = new WebSocket('ws://127.0.0.1:' + RELAY_PORT + '/ws?role=extension');
  await new Promise((resolve, reject) => { wsB.onopen = resolve; wsB.onerror = () => reject(new Error('wsB error')); });
  wsB.send(JSON.stringify({
    type: 'hello',
    role: 'extension',
    version: '0.5.1',
    sessionId: 'gb-ext-b222',
    availableProviders: ['chatgpt'],
    ua: 'mock-browser-profile-B',
  }));

  let poolStatus = null;
  await waitFor(async () => {
    const s = await (await fetch(RELAY_BASE + '/status')).json();
    if (s.ok && Array.isArray(s.data.extensionSessions) && s.data.extensionSessions.length === 2) {
      poolStatus = s.data;
      return true;
    }
    return false;
  }, 5000, '2 extension sessions connected');

  const sessIds = poolStatus.extensionSessions.map((s) => s.sessionId);
  check(
    wsA.readyState === WebSocket.OPEN &&
    wsB.readyState === WebSocket.OPEN &&
    poolStatus.extensionConnected === true &&
    poolStatus.extensionSessions.length === 2 &&
    sessIds.includes('gb-ext-a111') &&
    sessIds.includes('gb-ext-b222'),
    'Two extension WebSockets (ext-a gemini + ext-b chatgpt) stay simultaneously connected in extensionSessions pool',
    poolStatus.extensionSessions,
  );

  // Dynamic session.providers update event
  wsB.send(JSON.stringify({
    type: 'event',
    event: 'session.providers',
    sessionId: 'gb-ext-b222',
    data: { availableProviders: ['chatgpt', 'claude'] },
  }));
  await waitFor(async () => {
    const s = await (await fetch(RELAY_BASE + '/status')).json();
    const sb = (s.data.extensionSessions || []).find((x) => x.sessionId === 'gb-ext-b222');
    return sb && Array.isArray(sb.availableProviders) && sb.availableProviders.includes('claude');
  }, 3000, 'session.providers update');
  check(true, 'session.providers event dynamically updates availableProviders for ext-b');

  let chatCounter = 0;
  wsA.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== 'cmd') return;
    const p = msg.payload || {};
    extAReceived.push({ cmd: msg.cmd, payload: p });

    if (msg.cmd === 'probe') {
      wsA.send(JSON.stringify({
        type: 'result',
        id: msg.id,
        ok: true,
        data: {
          provider: 'gemini',
          url: 'https://gemini.google.com/app',
          health: { status: 'ok', summary: 'Gemini editor ready' },
        },
      }));
      return;
    }

    const promptStr = String(p.prompt || '');
    if (promptStr.includes('TRIGGER_RATE_LIMIT')) {
      setTimeout(() => {
        wsA.send(JSON.stringify({
          type: 'result',
          id: msg.id,
          ok: false,
          error: { code: 'RATE_LIMITED', message: 'You have reached your Gemini Pro quota limit' },
        }));
      }, 40);
      return;
    }

    if (promptStr.includes('STREAM_PROGRESS_TEST')) {
      setTimeout(() => {
        wsA.send(JSON.stringify({
          type: 'event',
          event: 'task.progress',
          id: msg.id,
          sessionId: 'gb-ext-a111',
          data: {
            phase: 'thinking',
            textLen: 22,
            partialText: 'Chunk 1: analyzing...',
            thoughtSummary: 'Evaluating architecture constraints',
            elapsedMs: 250,
            provider: 'gemini',
          },
        }));
      }, 250);

      setTimeout(() => {
        wsA.send(JSON.stringify({
          type: 'event',
          event: 'task.progress',
          id: msg.id,
          sessionId: 'gb-ext-a111',
          data: {
            phase: 'generating',
            textLen: 48,
            partialText: 'Chunk 1: analyzing...\nChunk 2: writing solution',
            thoughtSummary: 'Synthesizing final Markdown blocks',
            elapsedMs: 1100,
            provider: 'gemini',
          },
        }));
      }, 1100);

      setTimeout(() => {
        const url = p.chatUrl || ('https://gemini.google.com/app/stream-' + (++chatCounter));
        wsA.send(JSON.stringify({
          type: 'result',
          id: msg.id,
          ok: true,
          data: {
            text: 'Chunk 1: analyzing...\nChunk 2: writing solution\nFinal streamed output.\n' + (p.doneMarker || '<<TASK_DONE>>'),
            url,
            provider: 'gemini',
            activeModel: 'Gemini 3.1 Pro',
            mode: p.mode || 'default',
            doneMarkerSeen: true,
            citations: [{ title: 'Spec Doc', url: 'https://example.com/spec' }],
            artifacts: [{ title: 'example.mjs', lang: 'js', content: 'export const ok = true;\n' }],
          },
        }));
      }, 2400);
      return;
    }

    // Default fast response (used by Worktree & /v1 Gateway tests)
    const isStreamGateway = promptStr.includes('GATEWAY_STREAM_PROMPT');
    if (isStreamGateway) {
      setTimeout(() => {
        wsA.send(JSON.stringify({
          type: 'event',
          event: 'task.progress',
          id: msg.id,
          sessionId: 'gb-ext-a111',
          data: {
            phase: 'generating',
            textLen: 12,
            partialText: 'Hello stream',
            thoughtSummary: 'Quick thought',
            elapsedMs: 80,
            provider: 'gemini',
          },
        }));
      }, 70);
    }

    setTimeout(() => {
      const url = p.chatUrl || ('https://gemini.google.com/app/chat-' + (++chatCounter));
      wsA.send(JSON.stringify({
        type: 'result',
        id: msg.id,
        ok: true,
        data: {
          text: isStreamGateway
            ? 'Hello stream world!'
            : ('Gemini reply to: ' + promptStr.split('\n').pop() + (p.doneMarker ? ('\n' + p.doneMarker) : '')),
          url,
          provider: 'gemini',
          activeModel: 'Gemini 3.1 Pro',
          thoughtSummary: 'Quick thought',
          doneMarkerSeen: true,
        },
      }));
    }, isStreamGateway ? 220 : 60);
  };

  wsB.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== 'cmd') return;
    const p = msg.payload || {};
    extBReceived.push({ cmd: msg.cmd, payload: p });
    setTimeout(() => {
      const url = p.chatUrl || ('https://chatgpt.com/c/failover-' + (++chatCounter));
      wsB.send(JSON.stringify({
        type: 'result',
        id: msg.id,
        ok: true,
        data: {
          text: 'Recovered via ChatGPT failover!\n' + (p.doneMarker || '<<TASK_DONE>>'),
          url,
          provider: 'chatgpt',
          activeModel: 'GPT-5 Thinking',
          mode: p.mode || 'default',
          doneMarkerSeen: true,
          citations: [{ title: 'Failover Source', url: 'https://example.com/failover' }],
          artifacts: [{ title: 'patch.py', lang: 'python', content: 'def ok():\n    return True\n' }],
        },
      }));
    }, 60);
  };

  // 2b. Submit task to gemini with fallbackProviders: ['chatgpt'] -> ext-a returns RATE_LIMITED -> auto-failover to ext-b
  const failoverSub = await (await fetch(RELAY_BASE + '/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: 'TRIGGER_RATE_LIMIT test cross-provider failover',
      provider: 'gemini',
      fallbackProviders: ['chatgpt'],
      mode: 'deep_research',
    }),
  })).json();
  const failoverWait = await (await fetch(
    RELAY_BASE + '/tasks/' + encodeURIComponent(failoverSub.data.taskId) + '/wait?timeoutMs=15000'
  )).json();
  const foTask = failoverWait.data || {};
  check(
    failoverWait.ok === true &&
    foTask.status === 'done' &&
    typeof foTask.text === 'string' &&
    foTask.text.includes('Recovered via ChatGPT failover!') &&
    extAReceived.length >= 1 &&
    extBReceived.length === 1 &&
    Array.isArray(foTask.failoverHistory) &&
    foTask.failoverHistory.length === 1 &&
    Array.isArray(foTask.citations) &&
    foTask.citations.length === 1 &&
    Array.isArray(foTask.artifacts) &&
    foTask.artifacts.length === 1,
    'RATE_LIMITED on ext-a (gemini) automatically fails over to ext-b (chatgpt) with failoverHistory.length === 1 and preserves citations/artifacts',
    {
      status: foTask.status,
      provider: foTask.provider,
      failoverHistory: foTask.failoverHistory,
      citations: foTask.citations,
      artifacts: foTask.artifacts,
    },
  );

  // 2c. Live task.progress via GET /tasks/:id AND GET /tasks/:id/stream (SSE)
  const streamSub = await (await fetch(RELAY_BASE + '/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: 'STREAM_PROGRESS_TEST verify live SSE & GET /tasks/:id',
      provider: 'gemini',
    }),
  })).json();
  const streamTaskId = streamSub.data.taskId;

  // Start reading GET /tasks/:id/stream concurrently
  const ssePromise = (async () => {
    const res = await fetch(RELAY_BASE + '/tasks/' + encodeURIComponent(streamTaskId) + '/stream');
    const ct = res.headers.get('content-type') || '';
    const rawText = await res.text();
    return { status: res.status, contentType: ct, rawText };
  })();

  // Poll GET /tasks/:id mid-flight to capture live task.progress
  const midFlightTask = await waitFor(async () => {
    const t = await (await fetch(RELAY_BASE + '/tasks/' + encodeURIComponent(streamTaskId))).json();
    if (t.ok && t.data && t.data.progress && t.data.progress.phase) return t.data;
    return null;
  }, 3500, 'mid-flight task.progress on GET /tasks/:id');

  check(
    midFlightTask &&
    midFlightTask.progress &&
    (midFlightTask.progress.phase === 'thinking' || midFlightTask.progress.phase === 'generating') &&
    typeof midFlightTask.progress.partialText === 'string' &&
    midFlightTask.progress.partialText.includes('Chunk 1') &&
    typeof midFlightTask.progress.thoughtSummary === 'string' &&
    midFlightTask.progress.thoughtSummary.length > 0,
    'GET /tasks/:id exposes live task.progress (phase, partialText, thoughtSummary) while running',
    midFlightTask && midFlightTask.progress,
  );

  const sseResult = await ssePromise;
  check(
    sseResult.status === 200 &&
    sseResult.contentType.includes('text/event-stream') &&
    sseResult.rawText.includes('event: progress') &&
    sseResult.rawText.includes('Chunk 1: analyzing') &&
    sseResult.rawText.includes('event: done'),
    'GET /tasks/:id/stream streams SSE event: progress and event: done frames',
    { status: sseResult.status, contentType: sseResult.contentType, sample: sseResult.rawText.slice(0, 400) },
  );

  // 2d. MCP notifications/progress forwarding from live task.progress
  mcpProc = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
    env: { ...process.env, GB_RELAY: RELAY_BASE },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const mcp = new McpStdioClient(mcpProc);
  await mcp.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'v051-roadmap-test', version: '0.5.1' },
  });
  mcp.notify('notifications/initialized');

  const mcpProgResp = await mcp.request('tools/call', {
    name: 'gemini_worker_submit',
    arguments: {
      prompt: 'STREAM_PROGRESS_TEST via MCP progressToken',
      provider: 'gemini',
    },
    _meta: { progressToken: 'roadmap-prog-1' },
  }, 20000);
  const progNotifs = mcp.notifications.filter(
    (n) => n.method === 'notifications/progress' && n.params && n.params.progressToken === 'roadmap-prog-1'
  );
  check(
    mcpProgResp.result &&
    !mcpProgResp.result.isError &&
    progNotifs.length >= 1 &&
    progNotifs.some((n) => {
      const msgStr = JSON.stringify(n.params);
      return msgStr.includes('thinking') || msgStr.includes('generating') || msgStr.includes('Chunk') || msgStr.includes('Evaluating') || msgStr.includes('Synthesizing');
    }),
    'mcp/server.mjs emits live notifications/progress with DOM phase/thought/partialText during wait',
    progNotifs,
  );

  // =========================================================================
  // 3. P1 Worktree Lifecycle API & P2 Local /v1 OpenAI/Anthropic Gateway
  // =========================================================================
  console.log('\n--- 3. P1 Worktree Lifecycle & P2 /v1 Gateway ---');

  // 3a. Initialize temp git repository
  await runCmd('git', ['init'], { cwd: TEMP_REPO_DIR });
  await runCmd('git', ['config', 'user.email', 'test@gemini-bridge.local'], { cwd: TEMP_REPO_DIR });
  await runCmd('git', ['config', 'user.name', 'Gemini Bridge Test'], { cwd: TEMP_REPO_DIR });
  await runCmd('git', ['config', 'commit.gpgsign', 'false'], { cwd: TEMP_REPO_DIR });
  fs.writeFileSync(path.join(TEMP_REPO_DIR, 'app.txt'), 'line 1\n', 'utf8');
  await runCmd('git', ['add', 'app.txt'], { cwd: TEMP_REPO_DIR });
  await runCmd('git', ['commit', '-m', 'initial commit'], { cwd: TEMP_REPO_DIR });

  const wtSubRes = await fetch(RELAY_BASE + '/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: 'Implement worktree feature',
      provider: 'gemini',
      repo: TEMP_REPO_DIR,
      createWorktree: true,
    }),
  });
  const wtSubJson = await wtSubRes.json();
  check(
    wtSubRes.status === 202 &&
    wtSubJson.ok === true &&
    typeof wtSubJson.data.worktree === 'string' &&
    fs.existsSync(wtSubJson.data.worktree) &&
    !samePath(wtSubJson.data.worktree, TEMP_REPO_DIR),
    'POST /tasks with repo + createWorktree: true creates isolated git worktree on disk',
    wtSubJson,
  );
  const createdWtPath = wtSubJson.data.worktree;
  await fetch(RELAY_BASE + '/tasks/' + encodeURIComponent(wtSubJson.data.taskId) + '/wait?timeoutMs=10000');

  const wtListRes = await fetch(RELAY_BASE + '/worktrees');
  const wtListJson = await wtListRes.json();
  const wtItems = Array.isArray(wtListJson.data)
    ? wtListJson.data
    : (wtListJson.data && Array.isArray(wtListJson.data.worktrees) ? wtListJson.data.worktrees : []);
  const matchedWt = wtItems.find((w) => samePath(w.worktree || w.path, createdWtPath)) || wtItems[0];
  const wtId = matchedWt && (matchedWt.id || matchedWt.worktreeId || matchedWt.workerId);
  check(
    wtListRes.status === 200 &&
    wtListJson.ok === true &&
    Boolean(matchedWt) &&
    typeof wtId === 'string' &&
    wtId.length > 0,
    'GET /worktrees lists managed worktree with identifier (' + wtId + ')',
    wtListJson,
  );

  // Modify file in worktree and verify GET /worktrees/:id/diff shows '+' diff
  fs.writeFileSync(path.join(createdWtPath, 'app.txt'), 'line 1\nadded in worktree\n', 'utf8');
  const diffUncommittedJson = await (await fetch(RELAY_BASE + '/worktrees/' + encodeURIComponent(wtId) + '/diff')).json();
  const diffText1 = typeof diffUncommittedJson.data === 'string'
    ? diffUncommittedJson.data
    : String((diffUncommittedJson.data && (diffUncommittedJson.data.diff ?? diffUncommittedJson.data.patch)) || '');
  check(
    diffUncommittedJson.ok === true && diffText1.includes('+added in worktree'),
    'GET /worktrees/:id/diff returns unified diff containing +added in worktree',
    { diffPreview: diffText1.slice(0, 300) },
  );

  // Commit in worktree, verify branch diff or merge into main repo, then delete worktree
  await runCmd('git', ['add', 'app.txt'], { cwd: createdWtPath });
  await runCmd('git', ['commit', '-m', 'worktree change'], { cwd: createdWtPath });

  const mergeRes = await fetch(RELAY_BASE + '/worktrees/' + encodeURIComponent(wtId) + '/merge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const mergeJson = await mergeRes.json();
  const mainRepoContent = fs.readFileSync(path.join(TEMP_REPO_DIR, 'app.txt'), 'utf8');
  check(
    mergeRes.status === 200 &&
    mergeJson.ok === true &&
    mainRepoContent.includes('added in worktree'),
    'POST /worktrees/:id/merge merges committed worktree branch cleanly into base repo',
    { status: mergeRes.status, mergeJson, mainRepoContent },
  );

  const delWtRes = await fetch(RELAY_BASE + '/worktrees/' + encodeURIComponent(wtId), {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const delWtJson = await delWtRes.json();
  check(
    delWtRes.status === 200 &&
    delWtJson.ok === true &&
    !fs.existsSync(createdWtPath),
    'DELETE /worktrees/:id removes worktree directory cleanly',
    { status: delWtRes.status, delWtJson, stillExists: fs.existsSync(createdWtPath) },
  );

  // 3b. P2 Local /v1 OpenAI & Anthropic Compatible Gateway
  const modelsRes = await fetch(RELAY_BASE + '/v1/models');
  const modelsJson = await modelsRes.json();
  check(
    modelsRes.status === 200 &&
    modelsJson.object === 'list' &&
    Array.isArray(modelsJson.data) &&
    modelsJson.data.length >= 2,
    'GET /v1/models returns OpenAI-compatible model list',
    modelsJson,
  );

  // OpenAI POST /v1/chat/completions non-streaming turn 1 + turn 2 (multi-turn workerId reuse)
  const asksBeforeOai = extAReceived.length;
  const oaiTurn1Res = await fetch(RELAY_BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini',
      user: 'cursor-conv-42',
      messages: [{ role: 'user', content: 'Turn1 hello gateway' }],
    }),
  });
  const oaiTurn1Json = await oaiTurn1Res.json();
  const turn1Reply = oaiTurn1Json && oaiTurn1Json.choices && oaiTurn1Json.choices[0] &&
    oaiTurn1Json.choices[0].message && oaiTurn1Json.choices[0].message.content;
  check(
    oaiTurn1Res.status === 200 &&
    oaiTurn1Json.object === 'chat.completion' &&
    typeof turn1Reply === 'string' &&
    turn1Reply.includes('Gemini reply to:'),
    'POST /v1/chat/completions (JSON) returns valid OpenAI chat.completion',
    oaiTurn1Json,
  );

  const oaiTurn2Res = await fetch(RELAY_BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini',
      user: 'cursor-conv-42',
      messages: [
        { role: 'user', content: 'Turn1 hello gateway' },
        { role: 'assistant', content: turn1Reply || 'reply' },
        { role: 'user', content: 'Turn2 follow up question' },
      ],
    }),
  });
  const oaiTurn2Json = await oaiTurn2Res.json();
  const turn2ExtAsk = extAReceived[extAReceived.length - 1] && extAReceived[extAReceived.length - 1].payload;
  check(
    oaiTurn2Res.status === 200 &&
    extAReceived.length === asksBeforeOai + 2 &&
    turn2ExtAsk &&
    typeof turn2ExtAsk.chatUrl === 'string' &&
    turn2ExtAsk.chatUrl.startsWith('https://gemini.google.com/app/') &&
    turn2ExtAsk.newChat === false,
    'Multi-turn POST /v1/chat/completions reuses existing workerId and chatUrl (newChat: false)',
    { turn2ExtAsk, oaiTurn2Json },
  );

  // OpenAI POST /v1/chat/completions (stream: true SSE)
  const oaiStreamRes = await fetch(RELAY_BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini',
      stream: true,
      user: 'cursor-stream-1',
      messages: [{ role: 'user', content: 'GATEWAY_STREAM_PROMPT' }],
    }),
  });
  const oaiStreamText = await oaiStreamRes.text();
  check(
    oaiStreamRes.status === 200 &&
    (oaiStreamRes.headers.get('content-type') || '').includes('text/event-stream') &&
    oaiStreamText.includes('chat.completion.chunk') &&
    oaiStreamText.includes('Hello stream') &&
    oaiStreamText.includes('[DONE]'),
    'POST /v1/chat/completions (stream: true) emits OpenAI SSE chunks + [DONE]',
    { ct: oaiStreamRes.headers.get('content-type'), preview: oaiStreamText.slice(0, 400) },
  );

  // Anthropic POST /v1/messages (JSON)
  const anthRes = await fetch(RELAY_BASE + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'gemini',
      max_tokens: 1024,
      metadata: { user_id: 'claude-code-sess-1' },
      messages: [{ role: 'user', content: 'Anthropic JSON message test' }],
    }),
  });
  const anthJson = await anthRes.json();
  const anthTextBlock = Array.isArray(anthJson.content) ? anthJson.content.find((b) => b && b.type === 'text') : null;
  check(
    anthRes.status === 200 &&
    anthJson.type === 'message' &&
    anthJson.role === 'assistant' &&
    anthTextBlock &&
    typeof anthTextBlock.text === 'string' &&
    anthTextBlock.text.includes('Gemini reply to:'),
    'POST /v1/messages (JSON) returns Anthropic Messages format response',
    anthJson,
  );

  // Anthropic POST /v1/messages (stream: true SSE)
  const anthStreamRes = await fetch(RELAY_BASE + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'gemini',
      max_tokens: 1024,
      stream: true,
      metadata: { user_id: 'claude-code-stream-1' },
      messages: [{ role: 'user', content: 'GATEWAY_STREAM_PROMPT' }],
    }),
  });
  const anthStreamText = await anthStreamRes.text();
  check(
    anthStreamRes.status === 200 &&
    (anthStreamRes.headers.get('content-type') || '').includes('text/event-stream') &&
    anthStreamText.includes('message_start') &&
    anthStreamText.includes('content_block_delta') &&
    anthStreamText.includes('Hello stream') &&
    anthStreamText.includes('message_stop'),
    'POST /v1/messages (stream: true) emits Anthropic SSE message_start, content_block_delta, and message_stop',
    { ct: anthStreamRes.headers.get('content-type'), preview: anthStreamText.slice(0, 400) },
  );

  // =========================================================================
  // 4. P1/P2 CLI, Plugin Installer, Extension Packer & Source Invariants
  // =========================================================================
  console.log('\n--- 4. P1/P2 CLI, Plugin Installer, Extension Packer & Source Checks ---');

  const CLI_SCRIPT = path.join(ROOT, 'scripts', 'cli.mjs');

  // 4a. plugin install & uninstall in isolated TMP_HOME_DIR
  const plugInstall = await runCmd(
    process.execPath,
    [CLI_SCRIPT, 'plugin', 'install', '--target-home', TMP_HOME_DIR, '--json'],
    { env: { HOME: TMP_HOME_DIR, USERPROFILE: TMP_HOME_DIR } },
  );
  let plugInstallJson = null;
  try { plugInstallJson = JSON.parse(plugInstall.stdout); } catch (_) { /* ignore */ }

  const agSkillFile = path.join(TMP_HOME_DIR, '.agents', 'skills', 'gb-gemini', 'SKILL.md');
  const agMcpConfigFile = path.join(TMP_HOME_DIR, '.gemini', 'config', 'mcp_config.json');
  const claudeCmdFile = path.join(TMP_HOME_DIR, '.claude', 'commands', 'gb-gemini.md');
  const claudeAgentFile = path.join(TMP_HOME_DIR, '.claude', 'agents', 'gb-worker.md');

  const mcpCfgObj = fs.existsSync(agMcpConfigFile)
    ? JSON.parse(fs.readFileSync(agMcpConfigFile, 'utf8'))
    : null;

  check(
    plugInstall.exitCode === 0 &&
    plugInstallJson &&
    fs.existsSync(agSkillFile) &&
    fs.existsSync(claudeCmdFile) &&
    fs.existsSync(claudeAgentFile) &&
    mcpCfgObj &&
    mcpCfgObj.mcpServers &&
    Boolean(mcpCfgObj.mcpServers['gemini-bridge-worker']),
    'cli.mjs plugin install --target-home generates Antigravity skills, mcp_config.json entry, and Claude Code slash commands + haiku subagent',
    { exitCode: plugInstall.exitCode, stdout: plugInstall.stdout.slice(0, 400), stderr: plugInstall.stderr },
  );

  const plugUninstall = await runCmd(
    process.execPath,
    [CLI_SCRIPT, 'plugin', 'uninstall', '--target-home', TMP_HOME_DIR, '--json'],
    { env: { HOME: TMP_HOME_DIR, USERPROFILE: TMP_HOME_DIR } },
  );
  const mcpCfgAfter = fs.existsSync(agMcpConfigFile)
    ? JSON.parse(fs.readFileSync(agMcpConfigFile, 'utf8'))
    : { mcpServers: {} };
  check(
    plugUninstall.exitCode === 0 &&
    !fs.existsSync(agSkillFile) &&
    !fs.existsSync(claudeCmdFile) &&
    !fs.existsSync(claudeAgentFile) &&
    !(mcpCfgAfter.mcpServers && mcpCfgAfter.mcpServers['gemini-bridge-worker']),
    'cli.mjs plugin uninstall --target-home cleanly removes generated skills, commands, subagent, and MCP entry',
    { exitCode: plugUninstall.exitCode, stderr: plugUninstall.stderr },
  );

  // 4b. pack-extension --out <TMP_ZIP_PATH>
  const packRun = await runCmd(process.execPath, [CLI_SCRIPT, 'pack-extension', '--out', TMP_ZIP_PATH]);
  const zipExists = fs.existsSync(TMP_ZIP_PATH);
  const zipBuf = zipExists ? fs.readFileSync(TMP_ZIP_PATH) : Buffer.alloc(0);
  const hasZipMagic = zipBuf.length > 30 &&
    zipBuf[0] === 0x50 && zipBuf[1] === 0x4b && zipBuf[2] === 0x03 && zipBuf[3] === 0x04;
  const zipEntries = hasZipMagic ? readZipEntries(zipBuf) : new Map();
  const defaultsEntry = zipEntries.get('relay-defaults.json') || zipEntries.get('extension/relay-defaults.json');
  const embeddedDefaults = defaultsEntry && defaultsEntry.content
    ? JSON.parse(defaultsEntry.content.toString('utf8'))
    : null;
  check(
    packRun.exitCode === 0 &&
    hasZipMagic &&
    (zipEntries.has('manifest.json') || zipEntries.has('extension/manifest.json')) &&
    embeddedDefaults &&
    embeddedDefaults.relayUrl === 'ws://127.0.0.1:8765/ws',
    'cli.mjs pack-extension builds valid ZIP (PK\\x03\\x04) with embedded relay-defaults.json pinned to port 8765',
    {
      exitCode: packRun.exitCode,
      hasZipMagic,
      entryNames: [...zipEntries.keys()],
      embeddedDefaults,
      stderr: packRun.stderr,
    },
  );

  // 4c. launch-browser --dry-run --json
  const launchDry = await runCmd(process.execPath, [CLI_SCRIPT, 'launch-browser', '--dry-run', '--json']);
  const launchOut = launchDry.stdout + '\n' + launchDry.stderr;
  let launchJson = null;
  try { launchJson = JSON.parse(launchDry.stdout); } catch (_) { /* ignore */ }
  const launchArgsStr = launchJson ? JSON.stringify(launchJson) : launchOut;
  check(
    launchArgsStr.includes('--load-extension') &&
    !launchArgsStr.includes('--remote-debugging-port'),
    'cli.mjs launch-browser --dry-run --json includes --load-extension and NEVER passes --remote-debugging-port',
    { exitCode: launchDry.exitCode, launchJson, stderr: launchDry.stderr },
  );

  // 4d. Extension 6-Provider Registry, Markdown Code Blocks, Deep Research Plan Card & /probe Health
  const manifestJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  const extFiles = ['background.js', 'content.js', 'popup.js', 'providers.js']
    .map((f) => path.join(ROOT, 'extension', f))
    .filter((p) => fs.existsSync(p));
  const combinedExtSource = extFiles.map((p) => fs.readFileSync(p, 'utf8')).join('\n');
  const contentSource = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8') +
    (fs.existsSync(path.join(ROOT, 'extension', 'providers.js'))
      ? '\n' + fs.readFileSync(path.join(ROOT, 'extension', 'providers.js'), 'utf8')
      : '');
  const manifestStr = JSON.stringify(manifestJson);

  const sixProviders = ['gemini', 'chatgpt', 'claude', 'deepseek', 'kimi', 'grok'];
  const sixDomains = ['gemini.google.com', 'chatgpt.com', 'claude.ai', 'chat.deepseek.com', 'kimi', 'grok.com'];
  check(
    manifestJson.version === '0.5.1' &&
    sixDomains.every((d) => manifestStr.includes(d)) &&
    sixProviders.every((p) => combinedExtSource.includes(p)),
    'extension/manifest.json & extension scripts cover all 6 providers (gemini, chatgpt, claude, deepseek, kimi, grok)',
    { version: manifestJson.version, host_permissions: manifestJson.host_permissions },
  );

  check(
    (contentSource.includes('```') || (contentSource.includes('makeCodeFence') && contentSource.includes("'`'.repeat("))) &&
    (contentSource.includes('deep_research_plan') || contentSource.includes('Start research')) &&
    contentSource.includes('RATE_LIMITED') &&
    contentSource.includes('health'),
    'extension/content.js preserves fenced code blocks (```), handles Deep Research plan-confirmation cards, classifies RATE_LIMITED, and reports /probe health',
  );

  // 4e. Web Console v0.5.1, Worktrees & /v1 Gateway UI check
  const uiHtml = await (await fetch(RELAY_BASE + '/')).text();
  check(
    uiHtml.includes('v0.5.1') &&
    uiHtml.includes('/worktrees') &&
    uiHtml.includes('/v1'),
    'Web Console (GET /) renders v0.5.1 with Worktrees manager and /v1 Gateway quick-connect UI',
  );

  // 4f. package.json & CI workflow (.github/workflows/ci.yml or .github/ci.workflow.yml) validity
  const pkgPath = path.join(ROOT, 'package.json');
  const activeCiPath = path.join(ROOT, '.github', 'workflows', 'ci.yml');
  const templateCiPath = path.join(ROOT, '.github', 'ci.workflow.yml');
  const ciPath = fs.existsSync(activeCiPath) ? activeCiPath : templateCiPath;
  const pkgJson = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : null;
  const ciText = fs.existsSync(ciPath) ? fs.readFileSync(ciPath, 'utf8') : '';
  check(
    pkgJson &&
    pkgJson.name === 'gemini-bridge' &&
    pkgJson.version === '0.5.1' &&
    Object.keys(pkgJson.dependencies || {}).length === 0 &&
    pkgJson.bin &&
    pkgJson.bin['gemini-bridge'] &&
    typeof (pkgJson.scripts && pkgJson.scripts.test) === 'string' &&
    pkgJson.scripts.test.includes('v051-roadmap-test.mjs') &&
    ciText.includes('ubuntu-latest') &&
    ciText.includes('macos-latest') &&
    ciText.includes('windows-latest'),
    'package.json (v0.5.1, zero dependencies, bin, 6-suite npm test) and .github/workflows/ci.yml (3-OS matrix) are valid',
    { hasPkg: Boolean(pkgJson), hasCi: Boolean(ciText) },
  );

  console.log('\nv0.5.1 roadmap test ' + (process.exitCode ? 'FAILED' : 'PASSED') + ' (' + passed + ' checks)');
} catch (e) {
  console.error('TEST ERROR:', e);
  process.exitCode = 1;
} finally {
  try { fs.writeFileSync(RELAY_DEFAULTS_FILE, ORIGINAL_RELAY_DEFAULTS, 'utf8'); } catch (_) { /* ignore */ }
  try { await fetch(RELAY_BASE + '/remote-mcp/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (_) { /* ignore */ }
  try { wsA && wsA.close(); } catch (_) { /* ignore */ }
  try { wsB && wsB.close(); } catch (_) { /* ignore */ }
  try { mcpProc && mcpProc.stdin && mcpProc.stdin.end(); } catch (_) { /* ignore */ }
  try { mcpProc && mcpProc.kill(); } catch (_) { /* ignore */ }
  try { relay && relay.kill(); } catch (_) { /* ignore */ }
  await sleep(300);
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(process.exitCode || 0);
}
