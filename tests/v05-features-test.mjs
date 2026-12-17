// Gemini Bridge v0.5.0 Comprehensive Feature Test Suite.
// Uses isolated ports (relay: 18769, remote-mcp: 18770) and temporary state,
// workspace, multi-project, and worktree directories (never touches live port 8765).
//
// Verifies:
// 1. OAuth 2.0 full PKCE S256 handshake (401 WWW-Authenticate, RFC 9728 / RFC 8414
//    discovery + X-Forwarded-* origin, RFC 7591 dynamic registration, GET/POST
//    /oauth/authorize, /oauth/token authorization_code + refresh_token, MCP calls).
// 2. Read-Only safety mode (remoteMcpReadOnly toggle blocks write_file/edit_file/
//    run_command with READ_ONLY_MODE while allowing read tools, then restores access).
// 3. Multi-Project Workspace Inventory (POST/GET/DELETE/activate /projects,
//    MCP list_projects tool, per-call project selector, unknown project rejection,
//    and active task worktree lock overriding project selector).
// 4. Live Tool Audit Log & Diff Preview (GET /remote-mcp/audit newest-first with
//    READ_ONLY_MODE entry and edit_file +/- diffPreview, POST /remote-mcp/audit/clear).
// 5. Web UI dashboard HTML check (v0.5.0, Read-Only toggle, Project Inventory,
//    OAuth Discovery, and Audit Log UI elements).

import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RELAY_PORT = 18769;
const REMOTE_MCP_PORT = 18770;
const RELAY_BASE = 'http://127.0.0.1:' + RELAY_PORT;
const REMOTE_BASE = 'http://127.0.0.1:' + REMOTE_MCP_PORT;

const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-v05-state-'));
const WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-v05-ws-'));
const PROJ_A_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-v05-proja-'));
const PROJ_B_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-v05-projb-'));
const WORKTREE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-v05-wt-'));

// Seed files across default workspace, proj-a, proj-b, and worktree
fs.writeFileSync(path.join(WORKSPACE_DIR, 'seed.txt'), 'default workspace seed\nline two\n', 'utf8');
fs.writeFileSync(path.join(PROJ_A_DIR, 'a.txt'), 'hello from proj-a\n', 'utf8');
fs.writeFileSync(path.join(PROJ_B_DIR, 'b.txt'), 'hello from proj-b secret token\n', 'utf8');
fs.writeFileSync(path.join(WORKTREE_DIR, 'wt.txt'), 'inside locked worktree\n', 'utf8');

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
  console.log('relay v0.5.0 started on port ' + RELAY_PORT + ' (state=' + STATE_DIR + ')');

  // Start built-in Workspace MCP server
  const startRes = await fetch(RELAY_BASE + '/remote-mcp/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const startJson = await startRes.json();
  check(
    startRes.status === 200 && startJson.ok === true && startJson.data.running === true,
    'POST /remote-mcp/start launches Workspace MCP on isolated port ' + REMOTE_MCP_PORT,
    startJson,
  );

  const rmStatusInit = await (await fetch(RELAY_BASE + '/remote-mcp/status')).json();
  check(
    rmStatusInit.ok === true &&
    rmStatusInit.data.oauthSupported === true &&
    rmStatusInit.data.readOnly === false &&
    typeof rmStatusInit.data.oauthDiscoveryUrl === 'string' &&
    rmStatusInit.data.oauthDiscoveryUrl.endsWith('/.well-known/oauth-protected-resource'),
    'GET /remote-mcp/status exposes readOnly=false, oauthSupported=true, and oauthDiscoveryUrl',
    rmStatusInit.data,
  );

  // =========================================================================
  // 1. OAuth 2.0 full PKCE S256 handshake + Refresh Token flow
  // =========================================================================
  // 1a. Unauthenticated POST /mcp returns 401 with WWW-Authenticate resource_metadata
  const unauthResp = await rpcPost(REMOTE_BASE + '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' });
  const wwwAuth = unauthResp.headers.get('www-authenticate') || '';
  check(
    unauthResp.status === 401 &&
    wwwAuth.includes('Bearer') &&
    wwwAuth.includes('resource_metadata=') &&
    wwwAuth.includes('/.well-known/oauth-protected-resource'),
    'POST /mcp without auth returns 401 with WWW-Authenticate resource_metadata header',
    { status: unauthResp.status, wwwAuth },
  );

  // 1b. RFC 9728 Protected Resource Metadata (and /mcp suffix + X-Forwarded-* proxy origin)
  const prRes = await fetch(REMOTE_BASE + '/.well-known/oauth-protected-resource');
  const prJson = await prRes.json();
  check(
    prRes.status === 200 &&
    prJson.resource === REMOTE_BASE + '/mcp' &&
    Array.isArray(prJson.authorization_servers) &&
    prJson.authorization_servers.includes(REMOTE_BASE) &&
    Array.isArray(prJson.bearer_methods_supported) &&
    prJson.bearer_methods_supported.includes('header'),
    'GET /.well-known/oauth-protected-resource returns valid RFC 9728 metadata',
    prJson,
  );

  const prProxiedRes = await fetch(REMOTE_BASE + '/.well-known/oauth-protected-resource/mcp', {
    headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'tunnel.example.trycloudflare.com' },
  });
  const prProxiedJson = await prProxiedRes.json();
  check(
    prProxiedRes.status === 200 &&
    prProxiedJson.resource === 'https://tunnel.example.trycloudflare.com/mcp' &&
    prProxiedJson.authorization_servers[0] === 'https://tunnel.example.trycloudflare.com',
    'GET /.well-known/oauth-protected-resource/mcp respects X-Forwarded-Proto/Host origin',
    prProxiedJson,
  );

  // 1c. RFC 8414 Authorization Server Metadata
  const asRes = await fetch(REMOTE_BASE + '/.well-known/oauth-authorization-server');
  const asJson = await asRes.json();
  check(
    asRes.status === 200 &&
    asJson.issuer === REMOTE_BASE &&
    asJson.authorization_endpoint === REMOTE_BASE + '/oauth/authorize' &&
    asJson.token_endpoint === REMOTE_BASE + '/oauth/token' &&
    asJson.registration_endpoint === REMOTE_BASE + '/oauth/register' &&
    Array.isArray(asJson.response_types_supported) && asJson.response_types_supported.includes('code') &&
    Array.isArray(asJson.grant_types_supported) &&
    asJson.grant_types_supported.includes('authorization_code') &&
    asJson.grant_types_supported.includes('refresh_token') &&
    Array.isArray(asJson.code_challenge_methods_supported) && asJson.code_challenge_methods_supported.includes('S256'),
    'GET /.well-known/oauth-authorization-server returns valid RFC 8414 metadata',
    asJson,
  );

  // 1d. RFC 7591 Dynamic Client Registration
  const redirectUri = 'http://127.0.0.1:9999/oauth/callback';
  const regRes = await fetch(REMOTE_BASE + '/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'QA v0.5.0 PKCE Client',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const regJson = await regRes.json();
  const clientId = regJson && regJson.client_id;
  check(
    regRes.status === 201 &&
    typeof clientId === 'string' && clientId.length >= 8 &&
    Array.isArray(regJson.redirect_uris) && regJson.redirect_uris.includes(redirectUri),
    'POST /oauth/register registers dynamic client and returns 201 + client_id',
    regJson,
  );

  // 1e. PKCE S256 challenge + GET /oauth/authorize approval HTML + nonce extraction
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const oauthState = 'xyz-state-' + crypto.randomBytes(4).toString('hex');

  const authGetUrl = new URL(REMOTE_BASE + '/oauth/authorize');
  authGetUrl.searchParams.set('response_type', 'code');
  authGetUrl.searchParams.set('client_id', clientId);
  authGetUrl.searchParams.set('redirect_uri', redirectUri);
  authGetUrl.searchParams.set('state', oauthState);
  authGetUrl.searchParams.set('scope', 'mcp:tools');
  authGetUrl.searchParams.set('code_challenge', codeChallenge);
  authGetUrl.searchParams.set('code_challenge_method', 'S256');

  const authGetRes = await fetch(authGetUrl.toString());
  const authHtml = await authGetRes.text();
  const nonceMatch = authHtml.match(/name="nonce"\s+value="([^"]+)"/i) || authHtml.match(/value="([^"]+)"\s+name="nonce"/i);
  const nonce = nonceMatch ? nonceMatch[1] : '';
  check(
    authGetRes.status === 200 &&
    (authGetRes.headers.get('content-type') || '').includes('text/html') &&
    authHtml.includes('action="/oauth/authorize"') &&
    authHtml.includes('value="approve"') &&
    nonce.length >= 12,
    'GET /oauth/authorize returns 200 HTML approval form with CSRF nonce',
    { status: authGetRes.status, nonceLen: nonce.length },
  );

  // 1f. POST /oauth/authorize decision=approve returns 302 redirect with code & state
  const approveBody = new URLSearchParams({
    nonce,
    client_id: clientId,
    redirect_uri: redirectUri,
    decision: 'approve',
  }).toString();

  const authPostRes = await fetch(REMOTE_BASE + '/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: approveBody,
    redirect: 'manual',
  });
  const location = authPostRes.headers.get('location') || '';
  let authCode = '';
  let returnedState = '';
  try {
    const locUrl = new URL(location);
    authCode = locUrl.searchParams.get('code') || '';
    returnedState = locUrl.searchParams.get('state') || '';
  } catch (_) { /* invalid url */ }
  check(
    authPostRes.status === 302 &&
    location.startsWith(redirectUri) &&
    authCode.length >= 16 &&
    returnedState === oauthState,
    'POST /oauth/authorize with decision=approve returns 302 redirecting to redirect_uri?code=...&state=...',
    { status: authPostRes.status, location },
  );

  // 1g. POST /oauth/token with wrong PKCE verifier is rejected (security check)
  const badVerifierRes = await fetch(REMOTE_BASE + '/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: authCode,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: 'wrong-pkce-verifier-value',
    }).toString(),
  });
  check(
    badVerifierRes.status === 400,
    'POST /oauth/token rejects wrong PKCE code_verifier with 400',
    badVerifierRes.status,
  );

  // Note: re-authorize cleanly in case failed attempt consumed the one-time code
  let usableCode = authCode;
  const tokAttempt1 = await fetch(REMOTE_BASE + '/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: usableCode,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }).toString(),
  });
  let tokJson;
  let tokStatus = tokAttempt1.status;
  if (tokStatus === 200) {
    tokJson = await tokAttempt1.json();
  } else {
    // One-time code was consumed on bad verifier (strict RFC 7636 behavior) -> obtain fresh code
    const authGet2 = await (await fetch(authGetUrl.toString())).text();
    const nm2 = authGet2.match(/name="nonce"\s+value="([^"]+)"/i);
    const approve2 = await fetch(REMOTE_BASE + '/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        nonce: nm2 ? nm2[1] : '',
        client_id: clientId,
        redirect_uri: redirectUri,
        decision: 'approve',
      }).toString(),
      redirect: 'manual',
    });
    usableCode = new URL(approve2.headers.get('location') || 'http://invalid').searchParams.get('code') || '';
    const tokAttempt2 = await fetch(REMOTE_BASE + '/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: usableCode,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
    });
    tokStatus = tokAttempt2.status;
    tokJson = await tokAttempt2.json();
  }

  const accessToken = tokJson && tokJson.access_token;
  const refreshToken = tokJson && tokJson.refresh_token;
  check(
    tokStatus === 200 &&
    typeof accessToken === 'string' && accessToken.length >= 20 &&
    tokJson.token_type === 'Bearer' &&
    typeof refreshToken === 'string' && refreshToken.length >= 20,
    'POST /oauth/token (authorization_code + PKCE S256) returns access_token, Bearer, refresh_token',
    tokJson,
  );

  // Confirm oauth.json persisted in STATE_DIR
  check(
    fs.existsSync(path.join(STATE_DIR, 'oauth.json')),
    'OAuth clients & tokens persisted in <GB_STATE_DIR>/oauth.json',
  );

  // 1h. POST /mcp with OAuth Bearer access_token succeeds (initialize + tools/list = 7 tools)
  const oauthInit = await rpcPost(REMOTE_BASE + '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'qa-oauth', version: '0.5.0' } },
  }, { Authorization: 'Bearer ' + accessToken });
  const oauthSessionId = oauthInit.headers.get('mcp-session-id');
  check(
    oauthInit.status === 200 &&
    oauthInit.json && oauthInit.json.result &&
    oauthInit.json.result.serverInfo && oauthInit.json.result.serverInfo.version === '0.5.0' &&
    typeof oauthSessionId === 'string' && oauthSessionId.length > 0,
    'POST /mcp initialize with OAuth Bearer access_token succeeds (server version 0.5.0)',
    { status: oauthInit.status, serverInfo: oauthInit.json && oauthInit.json.result && oauthInit.json.result.serverInfo },
  );

  const oauthList = await rpcPost(REMOTE_BASE + '/mcp', {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {},
  }, { Authorization: 'Bearer ' + accessToken, 'Mcp-Session-Id': oauthSessionId });
  const toolNames = (oauthList.json && oauthList.json.result && Array.isArray(oauthList.json.result.tools))
    ? oauthList.json.result.tools.map((t) => t.name)
    : [];
  const expectedTools = ['list_dir', 'search_files', 'read_file', 'write_file', 'edit_file', 'run_command', 'list_projects'];
  check(
    oauthList.status === 200 &&
    toolNames.length === 7 &&
    expectedTools.every((n) => toolNames.includes(n)),
    'POST /mcp tools/list with OAuth Bearer token returns 7 tools including list_projects',
    toolNames,
  );

  // 1i. POST /oauth/token with grant_type=refresh_token returns fresh access_token that works on /mcp
  const refRes = await fetch(REMOTE_BASE + '/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    }).toString(),
  });
  const refJson = await refRes.json();
  const refreshedAccessToken = refJson && refJson.access_token;
  check(
    refRes.status === 200 &&
    typeof refreshedAccessToken === 'string' &&
    refreshedAccessToken.length >= 20 &&
    refreshedAccessToken !== accessToken &&
    refJson.token_type === 'Bearer',
    'POST /oauth/token (refresh_token) returns a fresh access_token',
    refJson,
  );

  const refInit = await rpcPost(REMOTE_BASE + '/mcp', {
    jsonrpc: '2.0',
    id: 3,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'qa-oauth-refresh', version: '0.5.0' } },
  }, { Authorization: 'Bearer ' + refreshedAccessToken });
  const activeSessionId = refInit.headers.get('mcp-session-id');
  check(
    refInit.status === 200 && typeof activeSessionId === 'string' && activeSessionId.length > 0,
    'Refreshed OAuth access_token works on POST /mcp',
    { status: refInit.status, sessionId: activeSessionId },
  );

  // Helper to call MCP tools using the refreshed OAuth Bearer access_token
  let rpcId = 10;
  async function callTool(name, args) {
    const resp = await rpcPost(REMOTE_BASE + '/mcp', {
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'tools/call',
      params: { name, arguments: args },
    }, { Authorization: 'Bearer ' + refreshedAccessToken, 'Mcp-Session-Id': activeSessionId });
    return {
      resp,
      isError: !!(resp.json && resp.json.result && resp.json.result.isError),
      payload: parseToolPayload(resp),
    };
  }

  // =========================================================================
  // 2. Read-Only Safety Mode
  // =========================================================================
  const roOnRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ remoteMcpReadOnly: true }),
  });
  const roOnJson = await roOnRes.json();
  const roStatus = await (await fetch(RELAY_BASE + '/remote-mcp/status')).json();
  const roHealth = await (await fetch(REMOTE_BASE + '/health')).json();
  check(
    roOnRes.status === 200 &&
    roOnJson.ok === true &&
    roOnJson.data.remoteMcpReadOnly === true &&
    roStatus.data.readOnly === true &&
    roHealth.readOnly === true,
    'POST /config { remoteMcpReadOnly: true } updates config, /remote-mcp/status, and /health',
    { cfg: roOnJson.data.remoteMcpReadOnly, status: roStatus.data.readOnly, health: roHealth.readOnly },
  );

  // Mutating tools rejected with READ_ONLY_MODE
  const roWrite = await callTool('write_file', { path: 'blocked.txt', content: 'should fail\n' });
  check(
    roWrite.isError === true &&
    roWrite.payload && roWrite.payload.error && roWrite.payload.error.code === 'READ_ONLY_MODE' &&
    !fs.existsSync(path.join(WORKSPACE_DIR, 'blocked.txt')),
    'Read-Only mode rejects write_file with READ_ONLY_MODE (isError: true)',
    roWrite.payload,
  );

  const roEdit = await callTool('edit_file', { path: 'seed.txt', target: 'line two', replacement: 'line hacked' });
  check(
    roEdit.isError === true &&
    roEdit.payload && roEdit.payload.error && roEdit.payload.error.code === 'READ_ONLY_MODE',
    'Read-Only mode rejects edit_file with READ_ONLY_MODE (isError: true)',
    roEdit.payload,
  );

  const roCmd = await callTool('run_command', { command: 'echo should_not_run' });
  check(
    roCmd.isError === true &&
    roCmd.payload && roCmd.payload.error && roCmd.payload.error.code === 'READ_ONLY_MODE',
    'Read-Only mode rejects run_command with READ_ONLY_MODE (isError: true)',
    roCmd.payload,
  );

  // Read-only tools still succeed
  const roRead = await callTool('read_file', { path: 'seed.txt' });
  check(
    !roRead.isError && roRead.payload && roRead.payload.ok === true && roRead.payload.content.includes('default workspace seed'),
    'Read-Only mode still allows read_file',
    roRead.payload,
  );

  const roList = await callTool('list_dir', { path: '.', depth: 2 });
  check(
    !roList.isError && roList.payload && roList.payload.ok === true &&
    roList.payload.entries.some((e) => e.path === 'seed.txt'),
    'Read-Only mode still allows list_dir',
    roList.payload,
  );

  const roSearch = await callTool('search_files', { pattern: 'default workspace seed' });
  check(
    !roSearch.isError && roSearch.payload && roSearch.payload.ok === true && roSearch.payload.count >= 1,
    'Read-Only mode still allows search_files',
    roSearch.payload,
  );

  const roProjects = await callTool('list_projects', {});
  check(
    !roProjects.isError && roProjects.payload && roProjects.payload.ok === true && roProjects.payload.readOnly === true,
    'Read-Only mode still allows list_projects and reports readOnly=true',
    roProjects.payload,
  );

  // Restore Full Access
  const roOffRes = await fetch(RELAY_BASE + '/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ remoteMcpReadOnly: false }),
  });
  const roOffJson = await roOffRes.json();
  check(
    roOffRes.status === 200 && roOffJson.ok === true && roOffJson.data.remoteMcpReadOnly === false,
    'POST /config { remoteMcpReadOnly: false } restores Full Access',
    roOffJson.data,
  );

  const okWrite = await callTool('write_file', { path: 'notes.txt', content: 'alpha line\nbeta original\ngamma line\n' });
  const okEdit = await callTool('edit_file', { path: 'notes.txt', target: 'beta original', replacement: 'beta updated_v050' });
  const okCmd = await callTool('run_command', { command: 'echo FULL_ACCESS_RESTORED' });
  check(
    !okWrite.isError && okWrite.payload && okWrite.payload.ok === true &&
    !okEdit.isError && okEdit.payload && okEdit.payload.ok === true &&
    !okCmd.isError && okCmd.payload && okCmd.payload.ok === true &&
    String(okCmd.payload.stdout || '').includes('FULL_ACCESS_RESTORED'),
    'Restoring Full Access re-enables write_file, edit_file, and run_command',
    { write: okWrite.payload, edit: okEdit.payload, cmd: okCmd.payload },
  );

  // =========================================================================
  // 3. Multi-Project Workspace Inventory
  // =========================================================================
  const addA = await (await fetch(RELAY_BASE + '/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'proj-a', path: PROJ_A_DIR }),
  })).json();
  const addB = await (await fetch(RELAY_BASE + '/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'proj-b', path: PROJ_B_DIR }),
  })).json();
  check(
    addA.ok === true && addB.ok === true && Array.isArray(addB.data.projects) && addB.data.projects.length === 2,
    'POST /projects registers proj-a and proj-b',
    addB,
  );

  const getProj = await (await fetch(RELAY_BASE + '/projects')).json();
  const pA = getProj.data && getProj.data.projects.find((p) => p.name === 'proj-a');
  const pB = getProj.data && getProj.data.projects.find((p) => p.name === 'proj-b');
  check(
    getProj.ok === true &&
    pA && pA.exists === true && samePath(pA.path, PROJ_A_DIR) &&
    pB && pB.exists === true && samePath(pB.path, PROJ_B_DIR),
    'GET /projects lists proj-a and proj-b with exists=true',
    getProj.data,
  );

  // MCP tool list_projects returns both projects
  const mcpListProj = await callTool('list_projects', {});
  const mcpProjs = (mcpListProj.payload && mcpListProj.payload.projects) || [];
  check(
    !mcpListProj.isError &&
    mcpListProj.payload && mcpListProj.payload.ok === true &&
    mcpProjs.some((p) => p.name === 'proj-a' && p.exists === true) &&
    mcpProjs.some((p) => p.name === 'proj-b' && p.exists === true),
    'MCP list_projects returns both proj-a and proj-b with exists=true',
    mcpListProj.payload,
  );

  // read_file with { project: 'proj-b', path: 'b.txt' } reads from proj-b without switching default workspace
  const readProjB = await callTool('read_file', { project: 'proj-b', path: 'b.txt' });
  const statusStillDefault = await (await fetch(RELAY_BASE + '/status')).json();
  check(
    !readProjB.isError &&
    readProjB.payload && readProjB.payload.ok === true &&
    readProjB.payload.content.includes('hello from proj-b secret token') &&
    samePath(statusStillDefault.data.workspaceDir, WORKSPACE_DIR),
    'read_file with { project: "proj-b", path: "b.txt" } reads from proj-b without changing default workspace',
    { payload: readProjB.payload, ws: statusStillDefault.data.workspaceDir },
  );

  // Unknown project rejected with PROJECT_NOT_FOUND
  const badProj = await callTool('read_file', { project: 'nonexistent-proj', path: 'x.txt' });
  check(
    badProj.isError === true &&
    badProj.payload && badProj.payload.error && badProj.payload.error.code === 'PROJECT_NOT_FOUND',
    'read_file with unknown project rejects with PROJECT_NOT_FOUND',
    badProj.payload,
  );

  // Active task worktree lock overrides project selector (highest priority)
  const stateFile = path.join(STATE_DIR, 'state.json');
  const savedState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const prevTasks = savedState.tasks;
  const lockTask = {
    taskId: 'task-wt-priority-v05',
    workerId: 'worker-wt-v05',
    status: 'running',
    worktree: WORKTREE_DIR,
    createdAt: Date.now(),
    startedAt: Date.now(),
  };
  if (Array.isArray(savedState.tasks)) {
    savedState.tasks = [...savedState.tasks, lockTask];
  } else if (savedState.tasks && typeof savedState.tasks === 'object') {
    savedState.tasks = { ...savedState.tasks, [lockTask.taskId]: lockTask };
  } else {
    savedState.tasks = [lockTask];
  }
  fs.writeFileSync(stateFile, JSON.stringify(savedState, null, 2), 'utf8');

  const wtOverrideRead = await callTool('read_file', { project: 'proj-b', path: 'wt.txt' });
  const wtOverrideBlockedB = await callTool('read_file', { project: 'proj-b', path: 'b.txt' });
  check(
    !wtOverrideRead.isError &&
    wtOverrideRead.payload && wtOverrideRead.payload.content.includes('inside locked worktree') &&
    wtOverrideBlockedB.isError === true,
    'Active task worktree lock overrides project selector (reads wt.txt, cannot read proj-b/b.txt)',
    { wtRead: wtOverrideRead.payload, bBlocked: wtOverrideBlockedB.payload },
  );

  // Restore state without active running worktree task
  savedState.tasks = prevTasks;
  fs.writeFileSync(stateFile, JSON.stringify(savedState, null, 2), 'utf8');

  // POST /projects/proj-b/activate updates active workspaceDir to proj-b
  const actRes = await fetch(RELAY_BASE + '/projects/proj-b/activate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const actJson = await actRes.json();
  const statusAfterAct = await (await fetch(RELAY_BASE + '/status')).json();
  check(
    actRes.status === 200 &&
    actJson.ok === true &&
    samePath(actJson.data.activeWorkspace, PROJ_B_DIR) &&
    samePath(statusAfterAct.data.workspaceDir, PROJ_B_DIR),
    'POST /projects/proj-b/activate switches active workspaceDir to proj-b',
    { actJson, statusWs: statusAfterAct.data.workspaceDir },
  );

  // DELETE /projects/proj-a removes proj-a
  const delRes = await fetch(RELAY_BASE + '/projects/proj-a', { method: 'DELETE' });
  const delJson = await delRes.json();
  const projAfterDel = await (await fetch(RELAY_BASE + '/projects')).json();
  check(
    delRes.status === 200 &&
    delJson.ok === true &&
    !projAfterDel.data.projects.some((p) => p.name === 'proj-a') &&
    projAfterDel.data.projects.some((p) => p.name === 'proj-b' && p.active === true),
    'DELETE /projects/proj-a removes proj-a and leaves proj-b active',
    projAfterDel.data,
  );

  // =========================================================================
  // 4. Live Tool Audit Log & Diff Preview
  // =========================================================================
  const auditRes = await fetch(RELAY_BASE + '/remote-mcp/audit?limit=100');
  const auditJson = await auditRes.json();
  const entries = (auditJson && auditJson.data && auditJson.data.entries) || [];

  // Verify newest-first order
  let isNewestFirst = entries.length >= 2;
  for (let i = 1; i < entries.length; i++) {
    const tPrev = Date.parse(entries[i - 1].ts) || Number(entries[i - 1].ts) || 0;
    const tCurr = Date.parse(entries[i].ts) || Number(entries[i].ts) || 0;
    if (tPrev < tCurr) {
      isNewestFirst = false;
      break;
    }
  }

  const roEntry = entries.find((e) => e.errorCode === 'READ_ONLY_MODE' && e.ok === false);
  const editEntry = entries.find((e) => e.tool === 'edit_file' && e.ok === true);
  const hasDiffMinus = !!(editEntry && typeof editEntry.diffPreview === 'string' && /(^|\n)-[^\n]*beta original/.test(editEntry.diffPreview));
  const hasDiffPlus = !!(editEntry && typeof editEntry.diffPreview === 'string' && /(^|\n)\+[^\n]*beta updated_v050/.test(editEntry.diffPreview));

  check(
    auditRes.status === 200 && auditJson.ok === true && entries.length >= 8 && isNewestFirst,
    'GET /remote-mcp/audit returns recorded tool calls newest-first',
    { count: entries.length, isNewestFirst, firstTs: entries[0] && entries[0].ts, lastTs: entries[entries.length - 1] && entries[entries.length - 1].ts },
  );

  check(
    Boolean(roEntry),
    'Audit log includes blocked READ_ONLY_MODE entry',
    roEntry,
  );

  check(
    Boolean(editEntry) && hasDiffMinus && hasDiffPlus,
    'Audit log includes edit_file entry with non-empty diffPreview containing - and + lines',
    editEntry && { tool: editEntry.tool, ok: editEntry.ok, diffPreview: editEntry.diffPreview },
  );

  // POST /remote-mcp/audit/clear clears the log
  const clrRes = await fetch(RELAY_BASE + '/remote-mcp/audit/clear', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const clrJson = await clrRes.json();
  const auditAfterClr = await (await fetch(RELAY_BASE + '/remote-mcp/audit')).json();
  check(
    clrRes.status === 200 &&
    clrJson.ok === true &&
    clrJson.data.cleared === true &&
    auditAfterClr.ok === true &&
    Array.isArray(auditAfterClr.data.entries) &&
    auditAfterClr.data.entries.length === 0,
    'POST /remote-mcp/audit/clear clears audit log so GET /remote-mcp/audit returns entries: []',
    { clrJson, after: auditAfterClr.data },
  );

  // =========================================================================
  // 5. Web UI Dashboard v0.5.0 Check
  // =========================================================================
  const uiRes = await fetch(RELAY_BASE + '/');
  const uiHtml = await uiRes.text();
  check(
    uiRes.status === 200 &&
    uiHtml.includes('v0.5.0') &&
    uiHtml.includes('mcpReadOnlyBtn') &&
    uiHtml.includes('READ-ONLY') &&
    uiHtml.includes('FULL ACCESS') &&
    uiHtml.includes('Project Inventory') &&
    uiHtml.includes('projectsTbody') &&
    uiHtml.includes('OAuth 2.0 Discovery URL') &&
    uiHtml.includes('mcpOauthDiscoveryUrl') &&
    uiHtml.includes('Live Workspace MCP Audit Log') &&
    uiHtml.includes('auditTbody') &&
    uiHtml.includes('clearAuditBtn'),
    'GET / HTML contains v0.5.0 Read-Only toggle, Project Inventory, OAuth Discovery, and Audit Log UI elements',
    { status: uiRes.status, len: uiHtml.length },
  );

  console.log('\nv0.5.0 features test ' + (process.exitCode ? 'FAILED' : 'PASSED') + ' (' + passed + ' checks)');
} catch (e) {
  console.error('TEST ERROR:', e);
  process.exitCode = 1;
} finally {
  try {
    await fetch(RELAY_BASE + '/remote-mcp/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  } catch (_) { /* ignore */ }
  try { relay.kill(); } catch (_) { /* ignore */ }
  await sleep(250);
  for (const dir of [STATE_DIR, WORKSPACE_DIR, PROJ_A_DIR, PROJ_B_DIR, WORKTREE_DIR]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  process.exit(process.exitCode || 0);
}
