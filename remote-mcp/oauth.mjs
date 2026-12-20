// Gemini Bridge - Zero-dependency Standard MCP OAuth 2.0 Server (v0.5.2).
// Implements RFC 9728 (Protected Resource Metadata), RFC 8414 (Authorization Server Metadata),
// RFC 7591 (Dynamic Client Registration), and OAuth 2.0 Authorization Code + PKCE (S256/plain)
// + Refresh Token flow with atomic persistence in <GB_STATE_DIR>/oauth.json.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BODY_BYTES = 1024 * 1024; // 1MB for OAuth endpoints
const ACCESS_TOKEN_TTL_SEC = 86400; // 24 hours
const REFRESH_TOKEN_TTL_MS = 30 * 86400 * 1000; // 30 days
const AUTH_CODE_TTL_MS = 120 * 1000; // 120 seconds
const NONCE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CLIENTS = 500;
const MAX_TOKENS = 1000;
const MAX_PENDING_NONCES = 500;
const MAX_AUTH_CODES = 500;

const DEFAULT_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
};

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function firstHeaderValue(val) {
  if (Array.isArray(val)) val = val[0];
  if (typeof val !== 'string') return '';
  return val.split(',')[0].trim();
}

function extractHostHostname(hostHeader) {
  const raw = firstHeaderValue(hostHeader).replace(/[\r\n\s]/g, '').toLowerCase();
  if (!raw) return '127.0.0.1';
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    return closeIdx >= 0 ? raw.slice(0, closeIdx + 1) : raw;
  }
  const colonIdx = raw.indexOf(':');
  return colonIdx >= 0 ? raw.slice(0, colonIdx) : raw;
}

/**
 * Returns true when the request arrived via a reverse proxy / Cloudflare tunnel
 * or targets a non-loopback Host header, or when GB_OAUTH_REQUIRE_TOKEN=1 is set.
 */
export function isProxiedOrRemoteRequest(req) {
  if (process.env.GB_OAUTH_REQUIRE_TOKEN === '1') return true;
  const headers = (req && req.headers) || {};
  if (
    firstHeaderValue(headers['x-forwarded-for']) ||
    firstHeaderValue(headers['x-forwarded-host']) ||
    firstHeaderValue(headers['cf-connecting-ip']) ||
    firstHeaderValue(headers.forwarded)
  ) {
    return true;
  }
  const xfProto = firstHeaderValue(headers['x-forwarded-proto']).toLowerCase();
  if (xfProto && xfProto !== 'http') {
    return true;
  }
  const hostname = extractHostHostname(headers.host);
  return hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]';
}

/**
 * Dynamically computes the public request origin (<proto>://<host>) from
 * X-Forwarded-Proto / X-Forwarded-Host / Host headers so OAuth discovery works
 * seamlessly on 127.0.0.1 and behind cloudflared / reverse-proxy HTTPS tunnels.
 */
export function getRequestOrigin(req, fallbackHost = '127.0.0.1', fallbackPort = 8766) {
  const rawProto = firstHeaderValue(req && req.headers && req.headers['x-forwarded-proto']).toLowerCase();
  const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : 'http';

  const rawHost = (
    firstHeaderValue(req && req.headers && req.headers['x-forwarded-host']) ||
    firstHeaderValue(req && req.headers && req.headers.host) ||
    ''
  ).replace(/[\r\n\s]/g, '');

  const effectiveHost = rawHost || `${fallbackHost}:${fallbackPort}`;
  return `${proto}://${effectiveHost}`;
}

function isValidHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      reject(err);
    });
  });
}

function parseFormOrJsonBody(req, rawBody) {
  const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase();
  const trimmed = rawBody.trim();
  if (!trimmed) return {};

  if (contentType.includes('application/json') || (!contentType.includes('application/x-www-form-urlencoded') && trimmed.startsWith('{'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  const params = new URLSearchParams(rawBody);
  const out = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function parseBasicAuth(req) {
  const auth = req && req.headers && req.headers.authorization;
  if (typeof auth !== 'string') return null;
  const m = auth.match(/^\s*Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  if (!m) return null;
  try {
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    return {
      client_id: decodeURIComponent(decoded.slice(0, idx)),
      client_secret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch (_) {
    return null;
  }
}

function writeJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    ...extraHeaders,
  });
  res.end(payload);
}

function writeHtml(res, statusCode, html, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html, 'utf8'),
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(html);
}

function writeEmpty(res, statusCode, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end();
}

function renderOwnerTokenErrorPage({ origin, clientName, clientId, reasonCode, message }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorization Blocked - Gemini Bridge Workspace MCP</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f17;
      --card: #121826;
      --border: #243046;
      --text: #e6edf7;
      --muted: #8fa1bc;
      --danger: #ef4444;
      --danger-bg: rgba(239, 68, 68, 0.14);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: radial-gradient(circle at top, #28141e 0%, var(--bg) 60%);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 480px;
      background: var(--card);
      border: 1px solid rgba(239, 68, 68, 0.45);
      border-radius: 16px;
      padding: 28px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--danger-bg);
      color: #fca5a5;
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 12px;
    }
    h1 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0 0 14px; color: var(--muted); font-size: 14px; line-height: 1.5; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: #fca5a5;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">${escapeHtml(reasonCode || 'OWNER_TOKEN_REQUIRED')}</div>
    <h1>Workspace Owner Token Verification Failed</h1>
    <p>${escapeHtml(message)}</p>
    <p>Client: <strong>${escapeHtml(clientName || clientId)}</strong> &middot; Server: <code>${escapeHtml(origin)}</code></p>
    <p>Copy your <strong>Workspace MCP Token</strong> from the local Gemini Bridge Web Console (<code>remote-mcp.json</code>) and retry the authorization flow.</p>
  </main>
</body>
</html>`;
}

function renderApprovalPage({
  origin,
  clientName,
  clientId,
  redirectUri,
  scope,
  state,
  codeChallenge,
  codeChallengeMethod,
  nonce,
  authEnabled = true,
  ownerTokenRequired = false,
}) {
  const pkceLabel = codeChallenge
    ? `PKCE (${codeChallengeMethod || 'plain'})`
    : 'No PKCE';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize Access - Gemini Bridge Workspace MCP</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f17;
      --card: #121826;
      --border: #243046;
      --text: #e6edf7;
      --muted: #8fa1bc;
      --accent: #38bdf8;
      --ok: #22c55e;
      --ok-hover: #16a34a;
      --danger: #ef4444;
      --danger-bg: rgba(239, 68, 68, 0.14);
      --pill-bg: rgba(56, 189, 248, 0.14);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: radial-gradient(circle at top, #152036 0%, var(--bg) 60%);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 480px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 28px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--pill-bg);
      color: var(--accent);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.02em;
      margin-bottom: 12px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 20px;
      line-height: 1.3;
    }
    p.sub {
      margin: 0 0 20px;
      color: var(--muted);
      font-size: 14px;
      line-height: 1.5;
    }
    .meta {
      background: rgba(11, 15, 23, 0.7);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
      margin-bottom: 22px;
      font-size: 13px;
    }
    .row {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      padding: 6px 0;
      border-bottom: 1px solid rgba(36, 48, 70, 0.6);
    }
    .row:last-child { border-bottom: none; }
    .label { color: var(--muted); flex-shrink: 0; }
    .val {
      color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      word-break: break-all;
      text-align: right;
    }
    .actions {
      display: flex;
      gap: 12px;
    }
    button {
      flex: 1;
      border: none;
      border-radius: 10px;
      padding: 12px 16px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease, transform 0.05s ease;
    }
    button:active { transform: translateY(1px); }
    .btn-approve {
      background: var(--ok);
      color: #052e16;
    }
    .btn-approve:hover { background: var(--ok-hover); color: #ffffff; }
    .btn-deny {
      background: var(--danger-bg);
      color: #fca5a5;
      border: 1px solid rgba(239, 68, 68, 0.35);
    }
    .btn-deny:hover { background: rgba(239, 68, 68, 0.25); }
    .foot {
      margin-top: 16px;
      font-size: 12px;
      color: var(--muted);
      text-align: center;
    }
    .token-box {
      margin-bottom: 18px;
    }
    .token-box label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
      color: var(--text);
    }
    .token-box input {
      width: 100%;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: rgba(11, 15, 23, 0.85);
      color: var(--text);
      font-size: 13px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .token-box .hint {
      margin-top: 6px;
      font-size: 12px;
      color: var(--muted);
      line-height: 1.4;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">Gemini Bridge Workspace MCP &middot; OAuth 2.0</div>
    <h1>Authorize Workspace Access</h1>
    <p class="sub"><strong>${escapeHtml(clientName || clientId)}</strong> is requesting permission to call sandboxed MCP workspace tools on this machine.</p>
    <div class="meta">
      <div class="row"><span class="label">Server</span><span class="val">${escapeHtml(origin)}</span></div>
      <div class="row"><span class="label">Client ID</span><span class="val">${escapeHtml(clientId)}</span></div>
      <div class="row"><span class="label">Redirect URI</span><span class="val">${escapeHtml(redirectUri)}</span></div>
      <div class="row"><span class="label">Scope</span><span class="val">${escapeHtml(scope)}</span></div>
      <div class="row"><span class="label">Security</span><span class="val">${escapeHtml(pkceLabel)}</span></div>
    </div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
      <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(state)}">
      <input type="hidden" name="scope" value="${escapeHtml(scope)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}">
      ${authEnabled ? `<div class="token-box">
        <label for="owner_token">Workspace Owner Token${ownerTokenRequired ? ' (Required for Public Tunnel)' : ' (Optional on Local Loopback)'}</label>
        <input type="password" id="owner_token" name="owner_token" autocomplete="off" placeholder="${ownerTokenRequired ? 'Enter Workspace MCP Token to prove ownership' : 'Optional on 127.0.0.1'}"${ownerTokenRequired ? ' required' : ''}>
        <div class="hint">${ownerTokenRequired ? 'Public tunnel / remote request detected: enter the Workspace MCP Token from your local Web Console to approve access.' : 'Direct loopback request: owner token is optional locally and enforced automatically over public tunnels.'}</div>
      </div>` : ''}
      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-deny">Deny</button>
        <button type="submit" name="decision" value="approve" class="btn-approve">Approve Access</button>
      </div>
    </form>
    <div class="foot">Tokens are stored locally in oauth.json and obey Read-Only / Worktree sandbox rules.</div>
  </main>
</body>
</html>`;
}

/**
 * Creates a zero-dependency OAuth 2.0 manager persisted at <stateDir>/oauth.json.
 */
export function createOAuthManager({
  stateDir,
  host = '127.0.0.1',
  getPort = () => 8766,
  corsHeaders = DEFAULT_CORS_HEADERS,
  expectedToken = '',
  authEnabled = true,
} = {}) {
  const effectiveAuthEnabled = Boolean(authEnabled && typeof expectedToken === 'string' && expectedToken.length > 0);
  const dir = path.resolve(stateDir);
  const oauthFilePath = path.join(dir, 'oauth.json');

  const pendingNonces = new Map(); // nonce -> { client_id, redirect_uri, state, scope, code_challenge, code_challenge_method, expiresAt }
  const authCodes = new Map(); // code -> { client_id, redirect_uri, scope, code_challenge, code_challenge_method, expiresAt }

  let store = {
    clients: {},
    accessTokens: {},
    refreshTokens: {},
  };

  function pruneMapEntries(obj, now, maxCount) {
    const entries = Object.entries(obj || {}).filter(([, v]) => {
      if (!v || typeof v !== 'object') return false;
      if (typeof v.expiresAt === 'number' && v.expiresAt <= now) return false;
      return true;
    });
    if (entries.length > maxCount) {
      entries.sort((a, b) => (Number(a[1].createdAt) || Number(a[1].client_id_issued_at) || 0) - (Number(b[1].createdAt) || Number(b[1].client_id_issued_at) || 0));
      entries.splice(0, entries.length - maxCount);
    }
    return Object.fromEntries(entries);
  }

  function loadStore() {
    const now = Date.now();
    try {
      if (!fs.existsSync(oauthFilePath)) {
        store = { clients: {}, accessTokens: {}, refreshTokens: {} };
        return store;
      }
      const raw = fs.readFileSync(oauthFilePath, 'utf8').trim();
      if (!raw) {
        store = { clients: {}, accessTokens: {}, refreshTokens: {} };
        return store;
      }
      const parsed = JSON.parse(raw);
      store = {
        clients: (parsed && parsed.clients && typeof parsed.clients === 'object' && !Array.isArray(parsed.clients)) ? parsed.clients : {},
        accessTokens: pruneMapEntries(parsed && parsed.accessTokens, now, MAX_TOKENS),
        refreshTokens: pruneMapEntries(parsed && parsed.refreshTokens, now, MAX_TOKENS),
      };
      return store;
    } catch (_) {
      store = { clients: {}, accessTokens: {}, refreshTokens: {} };
      return store;
    }
  }

  function saveStore() {
    const now = Date.now();
    store.clients = pruneMapEntries(store.clients, now, MAX_CLIENTS);
    store.accessTokens = pruneMapEntries(store.accessTokens, now, MAX_TOKENS);
    store.refreshTokens = pruneMapEntries(store.refreshTokens, now, MAX_TOKENS);

    fs.mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify(store, null, 2) + '\n';
    const tmpFile = `${oauthFilePath}.${process.pid}.${now}.${crypto.randomBytes(4).toString('hex')}.tmp`;

    try {
      fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, oauthFilePath);
    } catch (_) {
      try {
        fs.writeFileSync(oauthFilePath, payload, { encoding: 'utf8', mode: 0o600 });
      } catch (__) { /* ignore */ }
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch (__) { /* ignore */ }
    }
  }

  function pruneInMemory() {
    const now = Date.now();
    for (const [k, v] of pendingNonces.entries()) {
      if (!v || v.expiresAt <= now) pendingNonces.delete(k);
    }
    while (pendingNonces.size > MAX_PENDING_NONCES) {
      const oldest = pendingNonces.keys().next().value;
      if (!oldest) break;
      pendingNonces.delete(oldest);
    }
    for (const [k, v] of authCodes.entries()) {
      if (!v || v.expiresAt <= now) authCodes.delete(k);
    }
    while (authCodes.size > MAX_AUTH_CODES) {
      const oldest = authCodes.keys().next().value;
      if (!oldest) break;
      authCodes.delete(oldest);
    }
  }

  loadStore();

  function getOrigin(req) {
    return getRequestOrigin(req, host, getPort());
  }

  function verifyAccessToken(bearerToken) {
    if (typeof bearerToken !== 'string' || !bearerToken) return false;
    const now = Date.now();
    let rec = store.accessTokens[bearerToken];
    if (!rec) {
      loadStore();
      rec = store.accessTokens[bearerToken];
    }
    if (!rec || typeof rec !== 'object') return false;
    if (typeof rec.expiresAt !== 'number' || rec.expiresAt <= now) {
      delete store.accessTokens[bearerToken];
      return false;
    }
    return safeEqual(bearerToken, rec.token || bearerToken);
  }

  function issueTokenPair(clientId, scope = 'mcp:tools') {
    const now = Date.now();
    const accessToken = 'gba_' + crypto.randomBytes(24).toString('base64url');
    const refreshToken = 'gbr_' + crypto.randomBytes(24).toString('base64url');
    const finalScope = (typeof scope === 'string' && scope.trim()) ? scope.trim() : 'mcp:tools';

    store.accessTokens[accessToken] = {
      token: accessToken,
      client_id: clientId,
      scope: finalScope,
      createdAt: now,
      expiresAt: now + ACCESS_TOKEN_TTL_SEC * 1000,
    };
    store.refreshTokens[refreshToken] = {
      token: refreshToken,
      client_id: clientId,
      scope: finalScope,
      createdAt: now,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
    };
    saveStore();

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: finalScope,
    };
  }

  async function handleRegister(req, res) {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      writeJson(res, err.statusCode || 400, { error: 'invalid_request', error_description: err.message }, corsHeaders);
      return;
    }

    let body;
    try {
      body = rawBody.trim() ? JSON.parse(rawBody) : null;
    } catch (_) {
      body = null;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      writeJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Request body must be a JSON object' }, corsHeaders);
      return;
    }

    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 20) {
      writeJson(res, 400, {
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must be a non-empty array of valid http/https URLs',
      }, corsHeaders);
      return;
    }

    const normalizedUris = [];
    for (const uri of redirectUris) {
      if (!isValidHttpUrl(uri)) {
        writeJson(res, 400, {
          error: 'invalid_redirect_uri',
          error_description: `Invalid redirect_uri: ${String(uri)}`,
        }, corsHeaders);
        return;
      }
      if (!normalizedUris.includes(uri)) normalizedUris.push(uri);
    }

    const authMethod = body.token_endpoint_auth_method !== undefined
      ? String(body.token_endpoint_auth_method)
      : 'none';
    if (authMethod !== 'none' && authMethod !== 'client_secret_post') {
      writeJson(res, 400, {
        error: 'invalid_client_metadata',
        error_description: 'token_endpoint_auth_method must be "none" or "client_secret_post"',
      }, corsHeaders);
      return;
    }

    const grantTypes = Array.isArray(body.grant_types) && body.grant_types.length > 0
      ? body.grant_types.map(String)
      : ['authorization_code', 'refresh_token'];
    const responseTypes = Array.isArray(body.response_types) && body.response_types.length > 0
      ? body.response_types.map(String)
      : ['code'];
    const clientName = (typeof body.client_name === 'string' && body.client_name.trim())
      ? body.client_name.trim().slice(0, 128)
      : 'MCP OAuth Client';

    const clientId = 'gb_' + crypto.randomBytes(16).toString('hex');
    const clientSecret = authMethod === 'client_secret_post'
      ? 'gbs_' + crypto.randomBytes(24).toString('hex')
      : undefined;
    const issuedAt = Math.floor(Date.now() / 1000);

    const record = {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: normalizedUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: authMethod,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    };

    loadStore();
    store.clients[clientId] = record;
    saveStore();

    writeJson(res, 201, record, corsHeaders);
  }

  function handleAuthorizeGet(req, res, urlObj) {
    const sp = urlObj.searchParams;
    const responseType = sp.get('response_type') || '';
    const clientId = sp.get('client_id') || '';
    const redirectUri = sp.get('redirect_uri') || '';
    const state = sp.get('state') || '';
    const scope = (sp.get('scope') || 'mcp:tools').trim() || 'mcp:tools';
    const codeChallenge = sp.get('code_challenge') || '';
    const rawMethod = sp.get('code_challenge_method') || '';

    if (!clientId) {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'client_id is required' }, corsHeaders);
      return;
    }
    let client = store.clients[clientId];
    if (!client) {
      loadStore();
      client = store.clients[clientId];
    }
    if (!client) {
      writeJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id' }, corsHeaders);
      return;
    }

    if (!redirectUri || !Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(redirectUri)) {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'redirect_uri is missing or not registered for this client' }, corsHeaders);
      return;
    }

    if (responseType !== 'code') {
      writeJson(res, 400, { error: 'unsupported_response_type', error_description: 'Only response_type=code is supported' }, corsHeaders);
      return;
    }

    let codeChallengeMethod = '';
    if (codeChallenge) {
      codeChallengeMethod = rawMethod || 'plain';
      if (codeChallengeMethod !== 'S256' && codeChallengeMethod !== 'plain') {
        writeJson(res, 400, { error: 'invalid_request', error_description: 'code_challenge_method must be S256 or plain' }, corsHeaders);
        return;
      }
    } else if (rawMethod && rawMethod !== 'S256' && rawMethod !== 'plain') {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'code_challenge_method must be S256 or plain' }, corsHeaders);
      return;
    }

    pruneInMemory();
    const ownerTokenRequired = effectiveAuthEnabled && isProxiedOrRemoteRequest(req);
    const nonce = crypto.randomBytes(18).toString('base64url');
    pendingNonces.set(nonce, {
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      scope,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      requireOwnerToken: ownerTokenRequired,
      expiresAt: Date.now() + NONCE_TTL_MS,
    });

    const origin = getOrigin(req);
    const html = renderApprovalPage({
      origin,
      clientName: client.client_name,
      clientId,
      redirectUri,
      scope,
      state,
      codeChallenge,
      codeChallengeMethod,
      nonce,
      authEnabled: effectiveAuthEnabled,
      ownerTokenRequired,
    });

    writeHtml(res, 200, html, corsHeaders);
  }

  async function handleAuthorizePost(req, res) {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      writeJson(res, err.statusCode || 400, { error: 'invalid_request', error_description: err.message }, corsHeaders);
      return;
    }

    const body = parseFormOrJsonBody(req, rawBody);
    if (!body) {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'Invalid request body' }, corsHeaders);
      return;
    }

    pruneInMemory();
    const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
    const pending = nonce ? pendingNonces.get(nonce) : null;
    if (!pending || pending.expiresAt <= Date.now()) {
      if (nonce) pendingNonces.delete(nonce);
      writeJson(res, 400, { error: 'invalid_request', error_description: 'Invalid or expired authorization nonce' }, corsHeaders);
      return;
    }
    // Consume one-time CSRF nonce immediately
    pendingNonces.delete(nonce);

    const reqClientId = typeof body.client_id === 'string' && body.client_id.trim()
      ? body.client_id.trim()
      : pending.client_id;
    const reqRedirectUri = typeof body.redirect_uri === 'string' && body.redirect_uri.trim()
      ? body.redirect_uri.trim()
      : pending.redirect_uri;

    if (reqClientId !== pending.client_id || reqRedirectUri !== pending.redirect_uri) {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'client_id or redirect_uri does not match authorization request' }, corsHeaders);
      return;
    }

    let client = store.clients[pending.client_id];
    if (!client) {
      loadStore();
      client = store.clients[pending.client_id];
    }
    if (!client || !Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(pending.redirect_uri)) {
      writeJson(res, 400, { error: 'invalid_client', error_description: 'Client or redirect_uri is no longer valid' }, corsHeaders);
      return;
    }

    const decision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : 'deny';
    let targetUrl;
    try {
      targetUrl = new URL(pending.redirect_uri);
    } catch (_) {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'Invalid redirect_uri' }, corsHeaders);
      return;
    }

    if (decision === 'approve') {
      const providedOwnerToken = typeof body.owner_token === 'string' ? body.owner_token.trim() : '';
      const mustVerifyOwnerToken = effectiveAuthEnabled && (
        pending.requireOwnerToken ||
        isProxiedOrRemoteRequest(req) ||
        providedOwnerToken.length > 0
      );
      if (mustVerifyOwnerToken) {
        if (!providedOwnerToken || !safeEqual(providedOwnerToken, expectedToken)) {
          const reasonCode = !providedOwnerToken ? 'OWNER_TOKEN_REQUIRED' : 'OWNER_TOKEN_REQUIRED';
          const errHtml = renderOwnerTokenErrorPage({
            origin: getOrigin(req),
            clientName: client.client_name,
            clientId: pending.client_id,
            reasonCode,
            message: !providedOwnerToken
              ? 'OWNER_TOKEN_REQUIRED: Approving OAuth workspace access over a public tunnel requires entering the Workspace Owner Token.'
              : 'OWNER_TOKEN_REQUIRED: Invalid Workspace Owner Token provided.',
          });
          writeHtml(res, 403, errHtml, corsHeaders);
          return;
        }
      }

      const code = crypto.randomBytes(24).toString('base64url');
      authCodes.set(code, {
        client_id: pending.client_id,
        redirect_uri: pending.redirect_uri,
        scope: pending.scope || 'mcp:tools',
        code_challenge: pending.code_challenge || '',
        code_challenge_method: pending.code_challenge_method || '',
        expiresAt: Date.now() + AUTH_CODE_TTL_MS,
      });
      targetUrl.searchParams.set('code', code);
      if (pending.state) targetUrl.searchParams.set('state', pending.state);
    } else {
      targetUrl.searchParams.set('error', 'access_denied');
      targetUrl.searchParams.set('error_description', 'User denied the authorization request');
      if (pending.state) targetUrl.searchParams.set('state', pending.state);
    }

    writeEmpty(res, 302, {
      ...corsHeaders,
      Location: targetUrl.toString(),
    });
  }

  async function handleTokenPost(req, res) {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      writeJson(res, err.statusCode || 400, { error: 'invalid_request', error_description: err.message }, corsHeaders);
      return;
    }

    const body = parseFormOrJsonBody(req, rawBody);
    if (!body) {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'Invalid token request body' }, corsHeaders);
      return;
    }

    const basic = parseBasicAuth(req);
    const grantType = typeof body.grant_type === 'string' ? body.grant_type.trim() : '';
    const clientId = (typeof body.client_id === 'string' && body.client_id.trim())
      ? body.client_id.trim()
      : (basic ? basic.client_id : '');
    const clientSecret = (typeof body.client_secret === 'string' && body.client_secret)
      ? body.client_secret
      : (basic ? basic.client_secret : '');

    pruneInMemory();

    if (grantType === 'authorization_code') {
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri.trim() : '';
      const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';

      if (!code) {
        writeJson(res, 400, { error: 'invalid_request', error_description: 'code is required' }, corsHeaders);
        return;
      }

      const rec = authCodes.get(code);
      // One-time code: invalidate immediately upon lookup
      authCodes.delete(code);

      if (!rec || rec.expiresAt <= Date.now()) {
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired authorization code' }, corsHeaders);
        return;
      }

      if (clientId && clientId !== rec.client_id) {
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' }, corsHeaders);
        return;
      }

      if (redirectUri && redirectUri !== rec.redirect_uri) {
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, corsHeaders);
        return;
      }

      loadStore();
      const client = store.clients[rec.client_id];
      if (!client) {
        writeJson(res, 400, { error: 'invalid_client', error_description: 'Client no longer registered' }, corsHeaders);
        return;
      }

      if (client.token_endpoint_auth_method === 'client_secret_post') {
        if (!clientSecret || !safeEqual(clientSecret, client.client_secret)) {
          writeJson(res, 401, { error: 'invalid_client', error_description: 'Invalid client_secret' }, corsHeaders);
          return;
        }
      }

      if (rec.code_challenge) {
        if (!codeVerifier) {
          writeJson(res, 400, { error: 'invalid_grant', error_description: 'code_verifier is required for PKCE' }, corsHeaders);
          return;
        }
        const computed = rec.code_challenge_method === 'S256'
          ? crypto.createHash('sha256').update(codeVerifier, 'utf8').digest('base64url')
          : codeVerifier;
        if (!safeEqual(computed, rec.code_challenge)) {
          writeJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE code_verifier verification failed' }, corsHeaders);
          return;
        }
      }

      const tokenResponse = issueTokenPair(rec.client_id, rec.scope);
      writeJson(res, 200, tokenResponse, corsHeaders);
      return;
    }

    if (grantType === 'refresh_token') {
      const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
      if (!refreshToken) {
        writeJson(res, 400, { error: 'invalid_request', error_description: 'refresh_token is required' }, corsHeaders);
        return;
      }

      loadStore();
      const stored = store.refreshTokens[refreshToken];
      if (!stored || typeof stored.expiresAt !== 'number' || stored.expiresAt <= Date.now()) {
        if (stored) {
          delete store.refreshTokens[refreshToken];
          saveStore();
        }
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired refresh_token' }, corsHeaders);
        return;
      }

      if (clientId && clientId !== stored.client_id) {
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' }, corsHeaders);
        return;
      }

      const client = store.clients[stored.client_id];
      if (client && client.token_endpoint_auth_method === 'client_secret_post') {
        if (!clientSecret || !safeEqual(clientSecret, client.client_secret)) {
          writeJson(res, 401, { error: 'invalid_client', error_description: 'Invalid client_secret' }, corsHeaders);
          return;
        }
      }

      // Rotate refresh token
      delete store.refreshTokens[refreshToken];
      const tokenResponse = issueTokenPair(stored.client_id, stored.scope);
      writeJson(res, 200, tokenResponse, corsHeaders);
      return;
    }

    writeJson(res, 400, {
      error: 'unsupported_grant_type',
      error_description: `Unsupported grant_type: ${grantType || '(missing)'}`,
    }, corsHeaders);
  }

  /**
   * Handles OAuth 2.0 discovery and protocol routes.
   * Returns true if the request matched an OAuth route, false otherwise.
   */
  async function handleRequest(req, res, urlObj) {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = urlObj.pathname;

    // RFC 9728: OAuth Protected Resource Metadata
    if (
      pathname === '/.well-known/oauth-protected-resource' ||
      pathname === '/.well-known/oauth-protected-resource/' ||
      pathname === '/.well-known/oauth-protected-resource/mcp' ||
      pathname === '/.well-known/oauth-protected-resource/mcp/'
    ) {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method !== 'GET') {
        writeJson(res, 405, { error: 'invalid_request', error_description: 'Use GET' }, { ...corsHeaders, Allow: 'GET, OPTIONS' });
        return true;
      }
      const origin = getOrigin(req);
      writeJson(res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:tools'],
      }, corsHeaders);
      return true;
    }

    // RFC 8414: OAuth Authorization Server Metadata
    if (
      pathname === '/.well-known/oauth-authorization-server' ||
      pathname === '/.well-known/oauth-authorization-server/'
    ) {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method !== 'GET') {
        writeJson(res, 405, { error: 'invalid_request', error_description: 'Use GET' }, { ...corsHeaders, Allow: 'GET, OPTIONS' });
        return true;
      }
      const origin = getOrigin(req);
      writeJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256', 'plain'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      }, corsHeaders);
      return true;
    }

    // RFC 7591: Dynamic Client Registration
    if (pathname === '/oauth/register' || pathname === '/oauth/register/') {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method !== 'POST') {
        writeJson(res, 405, { error: 'invalid_request', error_description: 'Use POST /oauth/register' }, { ...corsHeaders, Allow: 'POST, OPTIONS' });
        return true;
      }
      await handleRegister(req, res);
      return true;
    }

    // Authorization Endpoint (GET approval page, POST approval decision)
    if (pathname === '/oauth/authorize' || pathname === '/oauth/authorize/') {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method === 'GET') {
        handleAuthorizeGet(req, res, urlObj);
        return true;
      }
      if (method === 'POST') {
        await handleAuthorizePost(req, res);
        return true;
      }
      writeJson(res, 405, { error: 'invalid_request', error_description: 'Use GET or POST /oauth/authorize' }, { ...corsHeaders, Allow: 'GET, POST, OPTIONS' });
      return true;
    }

    // Token Endpoint (authorization_code & refresh_token)
    if (pathname === '/oauth/token' || pathname === '/oauth/token/') {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method !== 'POST') {
        writeJson(res, 405, { error: 'invalid_request', error_description: 'Use POST /oauth/token' }, { ...corsHeaders, Allow: 'POST, OPTIONS' });
        return true;
      }
      await handleTokenPost(req, res);
      return true;
    }

    return false;
  }

  return {
    oauthFilePath,
    getOrigin,
    verifyAccessToken,
    handleRequest,
  };
}
