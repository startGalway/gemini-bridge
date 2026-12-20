#!/usr/bin/env node
// Gemini Bridge - Zero-dependency Streamable HTTP Workspace MCP Server (v0.5.2).
// Allows Gemini Web and ChatGPT Web (via Custom MCP Connector + HTTPS tunnel)
// to safely read/edit files and run commands inside the local workspace,
// registered multi-project inventory, or dynamically locked active task git worktree,
// with built-in OAuth 2.0 (PKCE), Read-Only safety mode, and real-time audit logging.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOAuthManager, getRequestOrigin, isProxiedOrRemoteRequest } from './oauth.mjs';
import {
  WORKSPACE_TOOLS,
  executeWorkspaceTool,
  resolveActiveWorkspace,
  resolveReadOnlyMode,
  resolveSafePath,
} from './tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const VERSION = '0.5.2';
export const PROTOCOL_VERSION = '2024-11-05';
export const SERVER_INFO = {
  name: 'gemini-bridge-workspace-mcp',
  version: VERSION,
};

const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4MB
const MAX_SESSIONS = 500;
const SECRET_MCP_PATH_RE = /^\/s\/([^/]+)\/mcp\/?$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
};

function defaultStateDir() {
  return process.env.GB_STATE_DIR
    ? path.resolve(process.env.GB_STATE_DIR)
    : path.join(ROOT, '.gemini-bridge');
}

/**
 * Timing-safe string comparison using SHA-256 digests so differing lengths
 * never leak timing or throw RangeError.
 */
function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Loads or generates a persistent random 24-hex token in <stateDir>/remote-mcp.json
 * ({ token, createdAt }). Returns the token string.
 */
export function loadOrCreateRemoteToken(stateDir = defaultStateDir()) {
  const dir = path.resolve(stateDir);
  const filePath = path.join(dir, 'remote-mcp.json');

  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.token === 'string' && parsed.token.trim().length > 0) {
          return parsed.token.trim();
        }
      }
    }
  } catch (_) {
    // Regenerate below if file is unreadable or corrupt
  }

  const token = crypto.randomBytes(12).toString('hex'); // 24 hex characters
  fs.mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify({ token, createdAt: Date.now() }, null, 2) + '\n';
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;

  try {
    fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, filePath);
  } catch (_) {
    try {
      fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
    } catch (__) { /* ignore */ }
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch (__) { /* ignore */ }
  }

  return token;
}

function writeJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function writeEmpty(res, statusCode, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end();
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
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

function extractBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return '';
  const m = auth.match(/^\s*Bearer\s+(.+?)\s*$/i);
  return m ? m[1] : '';
}

function toolTextResult(data, isError = false) {
  const res = {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
  if (isError) res.isError = true;
  return res;
}

/**
 * Creates the Streamable HTTP Workspace MCP server.
 */
export function createRemoteMcpServer(options = {}) {
  const host = options.host || process.env.GB_REMOTE_HOST || '127.0.0.1';
  const rawPort = options.port !== undefined ? options.port : (process.env.GB_REMOTE_PORT ?? 8766);
  const configuredPort = Number.isFinite(Number(rawPort)) ? Number(rawPort) : 8766;
  const stateDir = options.stateDir ? path.resolve(options.stateDir) : defaultStateDir();
  const fallbackWorkspaceDir = options.workspaceDir !== undefined
    ? options.workspaceDir
    : (process.env.GB_WORKSPACE_DIR || '');

  const noAuth = options.noAuth !== undefined
    ? Boolean(options.noAuth)
    : process.env.GB_REMOTE_NO_AUTH === '1';
  const authEnabled = !noAuth;
  const forceReadOnly = Boolean(options.readOnly === true);

  let token = '';
  if (authEnabled) {
    if (typeof options.token === 'string' && options.token.trim()) {
      token = options.token.trim();
    } else if (typeof process.env.GB_REMOTE_TOKEN === 'string' && process.env.GB_REMOTE_TOKEN.trim()) {
      token = process.env.GB_REMOTE_TOKEN.trim();
    } else {
      token = loadOrCreateRemoteToken(stateDir);
    }
  }

  let activePort = configuredPort;
  const oauth = createOAuthManager({
    stateDir,
    host,
    getPort: () => activePort,
    corsHeaders: CORS_HEADERS,
    expectedToken: authEnabled ? token : '',
    authEnabled,
  });

  const sessions = new Map(); // sessionId -> { createdAt }

  function createSession() {
    if (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey) sessions.delete(oldestKey);
    }
    const id = crypto.randomUUID();
    sessions.set(id, { createdAt: Date.now() });
    return id;
  }

  function isAuthorized(req, urlObj, routeType, pathToken) {
    if (!authEnabled) return true;
    if (routeType === 'secret') {
      return safeTokenEqual(pathToken, token);
    }
    const bearer = extractBearerToken(req);
    if (bearer) {
      if (safeTokenEqual(bearer, token)) return true;
      if (oauth.verifyAccessToken(bearer)) return true;
    }
    const queryToken = urlObj.searchParams.get('token') || '';
    if (queryToken && safeTokenEqual(queryToken, token)) return true;
    return false;
  }

  async function processRpcMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return {
        response: {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        },
        statusCode: 400,
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = msg.method;

    if (typeof method !== 'string' || !method) {
      return {
        response: {
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Invalid Request: missing method' },
        },
        statusCode: 400,
      };
    }

    if (method === 'notifications/initialized' || (!hasId && method.startsWith('notifications/'))) {
      if (!hasId) {
        return { response: null, statusCode: 202 };
      }
      return {
        response: { jsonrpc: '2.0', id, result: {} },
        statusCode: 200,
      };
    }

    if (method === 'initialize') {
      const sessionId = createSession();
      return {
        sessionId,
        statusCode: 200,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        },
      };
    }

    if (method === 'ping') {
      return {
        statusCode: 200,
        response: { jsonrpc: '2.0', id, result: {} },
      };
    }

    if (method === 'tools/list') {
      return {
        statusCode: 200,
        response: {
          jsonrpc: '2.0',
          id,
          result: { tools: WORKSPACE_TOOLS },
        },
      };
    }

    if (method === 'tools/call') {
      const params = (msg.params && typeof msg.params === 'object') ? msg.params : {};
      const toolName = params.name;
      if (typeof toolName !== 'string' || !toolName) {
        return {
          statusCode: 200,
          response: {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: tool name is required' },
          },
        };
      }

      try {
        const { result } = await executeWorkspaceTool(toolName, params.arguments, {
          stateDir,
          fallbackWorkspaceDir,
          forceReadOnly,
        });
        return {
          statusCode: 200,
          response: {
            jsonrpc: '2.0',
            id,
            result: toolTextResult(result, false),
          },
        };
      } catch (err) {
        if (err && typeof err.rpcCode === 'number') {
          return {
            statusCode: 200,
            response: {
              jsonrpc: '2.0',
              id,
              error: { code: err.rpcCode, message: err.message },
            },
          };
        }
        const code = (err && (err.toolCode || err.code)) || 'TOOL_ERROR';
        const message = (err && err.message) || String(err);
        return {
          statusCode: 200,
          response: {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ ok: false, error: { code, message } }, true),
          },
        };
      }
    }

    if (!hasId) {
      return { response: null, statusCode: 202 };
    }

    return {
      statusCode: 200,
      response: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    };
  }

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${host}:${configuredPort || 80}`);
    } catch (_) {
      writeJson(res, 400, { ok: false, error: { code: 'BAD_URL', message: 'Invalid request URL' } });
      return;
    }

    const pathname = urlObj.pathname;

    // 1. Health endpoint (no auth required, never leaks token)
    if (pathname === '/health' || pathname === '/health/') {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, CORS_HEADERS);
        return;
      }
      if (method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET /health' } }, { Allow: 'GET, OPTIONS' });
        return;
      }
      const ws = resolveActiveWorkspace({ stateDir, fallbackWorkspaceDir });
      const readOnly = resolveReadOnlyMode({ stateDir, forceReadOnly, workspaceRoot: ws.root });
      const authed = isAuthorized(req, urlObj, 'standard', '');
      const scrubHostPaths = !authed && isProxiedOrRemoteRequest(req);
      const healthBody = {
        ok: true,
        version: VERSION,
        ...(scrubHostPaths ? {} : {
          activeWorkspace: ws.root,
          activeWorktree: ws.activeWorktree,
        }),
        authEnabled,
        readOnly,
        oauthSupported: true,
      };
      writeJson(res, 200, healthBody, { 'Access-Control-Allow-Origin': '*' });
      return;
    }

    // 2. OAuth 2.0 discovery & protocol endpoints (RFC 9728 / RFC 8414 / RFC 7591 / PKCE)
    if (await oauth.handleRequest(req, res, urlObj)) {
      return;
    }

    // 3. Match MCP endpoints: /mcp or /s/:token/mcp
    let routeType = null;
    let pathToken = '';
    if (pathname === '/mcp' || pathname === '/mcp/') {
      routeType = 'standard';
    } else {
      const m = pathname.match(SECRET_MCP_PATH_RE);
      if (m) {
        routeType = 'secret';
        try {
          pathToken = decodeURIComponent(m[1]);
        } catch (_) {
          pathToken = m[1];
        }
      }
    }

    if (!routeType) {
      writeJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    }

    // CORS preflight (no auth required)
    if (method === 'OPTIONS') {
      writeEmpty(res, 204, CORS_HEADERS);
      return;
    }

    // Authenticate all non-OPTIONS MCP requests
    if (!isAuthorized(req, urlObj, routeType, pathToken)) {
      const origin = getRequestOrigin(req, host, activePort);
      writeJson(
        res,
        401,
        {
          ok: false,
          error: { code: 'UNAUTHORIZED', message: 'Invalid or missing remote MCP token' },
        },
        {
          ...CORS_HEADERS,
          'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        }
      );
      return;
    }

    // DELETE: session cleanup
    if (method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (typeof sid === 'string' && sid) {
        sessions.delete(sid);
      }
      writeEmpty(res, 204, CORS_HEADERS);
      return;
    }

    // GET: 405 cleanly for pure SSE probes, or 200 JSON metadata otherwise
    if (method === 'GET') {
      const accept = String(req.headers.accept || '').toLowerCase();
      if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
        writeJson(
          res,
          405,
          { ok: false, error: { code: 'SSE_NOT_SUPPORTED', message: 'Standalone SSE stream not supported; use POST' } },
          { ...CORS_HEADERS, Allow: 'POST, DELETE, OPTIONS' }
        );
        return;
      }
      writeJson(
        res,
        200,
        {
          ok: true,
          transport: 'streamable-http',
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: SERVER_INFO,
        },
        CORS_HEADERS
      );
      return;
    }

    if (method !== 'POST') {
      writeJson(
        res,
        405,
        { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: `Unsupported method: ${method}` } },
        { ...CORS_HEADERS, Allow: 'GET, POST, DELETE, OPTIONS' }
      );
      return;
    }

    // POST: JSON-RPC 2.0
    let rawBody;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      const status = (err && err.statusCode) || 400;
      writeJson(
        res,
        status,
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: err.message || 'Failed to read body' } },
        CORS_HEADERS
      );
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch (_) {
      writeJson(
        res,
        400,
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } },
        CORS_HEADERS
      );
      return;
    }

    const reqSessionId = typeof req.headers['mcp-session-id'] === 'string'
      ? req.headers['mcp-session-id']
      : '';

    // Batch JSON-RPC support
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeJson(
          res,
          400,
          { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } },
          CORS_HEADERS
        );
        return;
      }
      const responses = [];
      let assignedSessionId = reqSessionId;
      for (const item of parsed) {
        const outcome = await processRpcMessage(item);
        if (outcome.sessionId) assignedSessionId = outcome.sessionId;
        if (outcome.response !== null) responses.push(outcome.response);
      }
      const extra = assignedSessionId
        ? { ...CORS_HEADERS, 'Mcp-Session-Id': assignedSessionId }
        : CORS_HEADERS;
      if (responses.length === 0) {
        writeEmpty(res, 202, extra);
      } else {
        writeJson(res, 200, responses, extra);
      }
      return;
    }

    // Single JSON-RPC message
    const outcome = await processRpcMessage(parsed);
    const sessionHeader = outcome.sessionId || reqSessionId;
    const extra = sessionHeader
      ? { ...CORS_HEADERS, 'Mcp-Session-Id': sessionHeader }
      : CORS_HEADERS;

    if (outcome.response === null) {
      writeEmpty(res, outcome.statusCode || 202, extra);
      return;
    }

    writeJson(res, outcome.statusCode || 200, outcome.response, extra);
  });

  const handle = {
    server,
    host,
    port: configuredPort,
    token: authEnabled ? token : '',
    authEnabled,
    stateDir,
    listen: (...args) => server.listen(...args),
    address: () => server.address(),
    getWorkspaceInfo: () => resolveActiveWorkspace({ stateDir, fallbackWorkspaceDir }),
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(configuredPort, host, () => {
          server.removeListener('error', onError);
          const addr = server.address();
          const actualPort = (addr && typeof addr === 'object') ? addr.port : configuredPort;
          activePort = actualPort;
          handle.port = actualPort;
          const baseUrl = `http://${host}:${actualPort}`;
          const ws = resolveActiveWorkspace({ stateDir, fallbackWorkspaceDir });
          const readOnly = resolveReadOnlyMode({ stateDir, forceReadOnly, workspaceRoot: ws.root });
          resolve({
            host,
            port: actualPort,
            baseUrl,
            healthUrl: `${baseUrl}/health`,
            endpointUrl: `${baseUrl}/mcp`,
            secretPathUrl: authEnabled ? `${baseUrl}/s/${token}/mcp` : `${baseUrl}/mcp`,
            oauthDiscoveryUrl: `${baseUrl}/.well-known/oauth-protected-resource`,
            authEnabled,
            readOnly,
            token: authEnabled ? token : null,
            workspace: ws,
            cloudflaredCmd: `cloudflared tunnel --url ${baseUrl}`,
          });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };

  return handle;
}

export {
  resolveSafePath,
  resolveActiveWorkspace,
  resolveReadOnlyMode,
  WORKSPACE_TOOLS,
  createOAuthManager,
  getRequestOrigin,
  isProxiedOrRemoteRequest,
};

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(path.resolve(process.argv[1]));
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  } catch (_) {
    const entry = path.resolve(process.argv[1]);
    const self = path.resolve(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  }
}

if (isMainModule()) {
  const srv = createRemoteMcpServer();
  srv.start()
    .then((info) => {
      console.log('');
      console.log(`Gemini Bridge Workspace MCP v${VERSION} (Streamable HTTP)`);
      console.log('------------------------------------------------------------');
      console.log(`  Listen         : ${info.host}:${info.port}`);
      console.log(`  Health         : ${info.healthUrl}`);
      console.log(`  Endpoint (Auth): ${info.endpointUrl}`);
      console.log(`  Secret Path URL: ${info.secretPathUrl}`);
      console.log(`  OAuth Discovery: ${info.oauthDiscoveryUrl}`);
      console.log(`  Auth Enabled   : ${info.authEnabled ? 'yes (OAuth 2.0 PKCE / Bearer / ?token / /s/<token>/mcp)' : 'NO (GB_REMOTE_NO_AUTH=1)'}`);
      console.log(`  Safety Mode    : ${info.readOnly ? 'READ-ONLY (writes & shell disabled)' : 'FULL ACCESS'}`);
      console.log(`  Workspace Root : ${info.workspace.root} (${info.workspace.source})`);
      console.log(`  State Dir      : ${srv.stateDir}`);
      console.log(`  Tunnel Hint    : ${info.cloudflaredCmd}`);
      console.log('------------------------------------------------------------');
      console.log('');

      const shutdown = () => {
        srv.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[remote-mcp] Failed to start server:', err && err.message ? err.message : err);
      process.exit(1);
    });
}
