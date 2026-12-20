#!/usr/bin/env node
// Gemini Bridge - local relay (v0.5.2).
//   - WebSocket endpoint for browser extensions:    ws://127.0.0.1:8765/ws
//   - HTTP JSON API for local agents & Web Console: http://127.0.0.1:8765/ask | /probe | /status | /tasks | /worktrees
//   - Local OpenAI & Anthropic Gateway:             http://127.0.0.1:8765/v1/models | /v1/chat/completions | /v1/messages
// Binds to loopback only with strict Origin / Sec-Fetch-Site / Content-Type CSRF & WS hijack protection.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MiniWebSocket, acceptKey } from './ws.mjs';
import {
  TaskStore,
  STATE_DIR,
  ROOT,
  AUDIT_LOG_FILE,
  isValidHttpUrl,
  normalizeConnectorMention,
} from './task-store.mjs';
import { TunnelManager, normalizePublicUrl } from './tunnel.mjs';
import {
  createManagedWorktree,
  listManagedWorktrees,
  getManagedWorktreeDiff,
  mergeManagedWorktree,
  removeManagedWorktree,
} from './worktree.mjs';
import { createGatewayHandler } from './gateway.mjs';
import {
  createBrowserManager,
  SUPPORTED_BROWSER_PREFERENCES,
  resolveWorkerBrowserProfileDir,
} from './browser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, 'ui.html');
const REMOTE_MCP_SCRIPT = path.join(ROOT, 'remote-mcp', 'server.mjs');
const REMOTE_TOKEN_FILE = path.join(STATE_DIR, 'remote-mcp.json');

const VERSION = '0.5.2';
const HOST = process.env.GB_HOST || '127.0.0.1';
const PORT = Number(process.env.GB_PORT || 8765);
const TOKEN = process.env.GB_TOKEN || '';
const MAX_ATTACHMENTS = Math.max(1, Number(process.env.GB_MAX_ATTACHMENTS || 10));
const MAX_FILE_BYTES = Math.max(1, Number(process.env.GB_MAX_FILE_MB || 20)) * 1024 * 1024;
const SUPPORTED_PROVIDERS = ['gemini', 'chatgpt', 'claude', 'deepseek', 'kimi', 'grok'];
const SUPPORTED_MODES = ['default', 'deep_research', 'canvas', 'web_search'];
const SUPPORTED_WORKSPACE_MCP_MODES = ['builtin', 'external', 'none'];
const SUPPORTED_PREFIX_SCOPES = ['always', 'coding'];
const CONNECTOR_PRESETS = ['@webcodex', '@workspace', '@filesystem', '@desktop-commander', '@github'];
const FAILOVER_ERROR_CODES = new Set([
  'RATE_LIMITED',
  'MODEL_CAP_REACHED',
  'AUTH_REQUIRED',
  'CAPTCHA_REQUIRED',
  'NO_PROVIDER_TAB',
]);
const DEFAULT_TIMEOUT_MS = Number(process.env.GB_TIMEOUT_MS || 180000);
const DEFAULT_TASK_TIMEOUT_MS = 600000;
const MAX_QUEUE = Math.max(20, Number(process.env.GB_MAX_QUEUE || 50));
const MAX_PROJECTS = 50;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const HEARTBEAT_MS = 15000;

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.py': 'text/x-python',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
};

function normalizeProvider(raw, fallback = 'gemini') {
  if (raw == null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (s === 'gemini' || s === 'google') return 'gemini';
  if (s === 'chatgpt' || s === 'openai' || s === 'gpt') return 'chatgpt';
  if (s === 'claude' || s === 'anthropic') return 'claude';
  if (s === 'deepseek') return 'deepseek';
  if (s === 'kimi' || s === 'moonshot') return 'kimi';
  if (s === 'grok' || s === 'xai') return 'grok';
  return null;
}

function normalizeMode(raw, fallback = undefined) {
  if (raw == null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (SUPPORTED_MODES.includes(s)) return s;
  return null;
}

function normalizeFallbackProviders(raw, primaryProvider) {
  if (raw == null || raw === '') return { ok: true, list: [] };
  let items;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    items = raw.split(',').map((s) => s.trim()).filter(Boolean);
  } else {
    return {
      ok: false,
      error: { code: 'INVALID_PROVIDER', message: 'fallbackProviders 必须是 provider 字符串数组' },
    };
  }

  const out = [];
  for (const item of items) {
    const p = normalizeProvider(item, null);
    if (!p) {
      return {
        ok: false,
        error: {
          code: 'INVALID_PROVIDER',
          message: `不支持的 fallback provider: ${String(item)}（支持: ${SUPPORTED_PROVIDERS.join(', ')}）`,
        },
      };
    }
    if (p !== primaryProvider && !out.includes(p)) {
      out.push(p);
    }
  }
  return { ok: true, list: out };
}

function validateAttachments(raw) {
  if (raw == null) return { ok: true, items: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, status: 400, error: { code: 'INVALID_ATTACHMENTS', message: 'attachments 必须是文件路径字符串数组' } };
  }
  if (raw.length > MAX_ATTACHMENTS) {
    return { ok: false, status: 400, error: { code: 'TOO_MANY_ATTACHMENTS', message: `单次最多上传 ${MAX_ATTACHMENTS} 个附件` } };
  }
  const items = [];
  for (const entry of raw) {
    const filePath = typeof entry === 'string' ? entry.trim() : '';
    if (!filePath) {
      return { ok: false, status: 400, error: { code: 'INVALID_ATTACHMENTS', message: 'attachments 中包含空路径' } };
    }
    const resolved = path.resolve(filePath);
    let st;
    try {
      st = fs.statSync(resolved);
    } catch (_) {
      return { ok: false, status: 400, error: { code: 'ATTACHMENT_NOT_FOUND', message: '附件文件不存在: ' + resolved } };
    }
    if (!st.isFile()) {
      return { ok: false, status: 400, error: { code: 'INVALID_ATTACHMENTS', message: '附件不是普通文件: ' + resolved } };
    }
    if (st.size > MAX_FILE_BYTES) {
      return { ok: false, status: 413, error: { code: 'ATTACHMENT_TOO_LARGE', message: `附件超过大小限制 (${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB): ${resolved}` } };
    }
    const ext = path.extname(resolved).toLowerCase();
    items.push({
      name: path.basename(resolved),
      path: resolved,
      mimeType: MIME_BY_EXT[ext] || 'application/octet-stream',
      size: st.size,
    });
  }
  return { ok: true, items };
}

function encodeAttachmentsForExt(metaList) {
  if (!Array.isArray(metaList) || !metaList.length) return undefined;
  return metaList.map((m) => ({
    name: m.name,
    mimeType: m.mimeType,
    size: m.size,
    dataBase64: fs.readFileSync(m.path).toString('base64'),
  }));
}

const taskStore = new TaskStore({ stateDir: STATE_DIR });

function parseEnvNumber(name) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function normalizePathKey(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const resolved = path.resolve(p.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  const na = normalizePathKey(a);
  const nb = normalizePathKey(b);
  return !!(na && nb && na === nb);
}

function validateProjectEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: { code: 'INVALID_PROJECT', message: '项目项必须是 JSON 对象' } };
  }
  if (typeof raw.name !== 'string') {
    return { ok: false, error: { code: 'INVALID_PROJECT', message: 'name 必须是字符串' } };
  }
  const name = raw.name.trim();
  if (!name || name.length > 64 || /[\r\n\0]/.test(name)) {
    return { ok: false, error: { code: 'INVALID_PROJECT', message: 'name 长度必须在 1..64 字符之间且不能包含控制字符' } };
  }
  if (typeof raw.path !== 'string') {
    return { ok: false, error: { code: 'INVALID_PROJECT', message: 'path 必须是字符串' } };
  }
  const rawPath = raw.path.trim();
  if (!rawPath || rawPath.length > 2000) {
    return { ok: false, error: { code: 'INVALID_PROJECT', message: 'path 不能为空且长度不能超过 2000 字符' } };
  }
  return { ok: true, project: { name, path: path.resolve(rawPath) } };
}

function normalizePersistedProjects(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const checked = validateProjectEntry(item);
    if (!checked.ok) continue;
    if (seen.has(checked.project.name)) continue;
    seen.add(checked.project.name);
    out.push(checked.project);
    if (out.length >= MAX_PROJECTS) break;
  }
  return out;
}

function validateWorkspaceProjects(raw) {
  if (!Array.isArray(raw)) {
    return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workspaceProjects 必须是数组' } };
  }
  if (raw.length > MAX_PROJECTS) {
    return { ok: false, error: { code: 'INVALID_CONFIG', message: `workspaceProjects 最多支持 ${MAX_PROJECTS} 个项目` } };
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const checked = validateProjectEntry(item);
    if (!checked.ok) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: checked.error.message } };
    }
    if (seen.has(checked.project.name)) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: `workspaceProjects 包含重复项目名: ${checked.project.name}` } };
    }
    seen.add(checked.project.name);
    out.push(checked.project);
  }
  return { ok: true, projects: out };
}

function getGitBranch(dir) {
  return new Promise((resolve) => {
    if (!dir || typeof dir !== 'string') {
      resolve(null);
      return;
    }
    try {
      if (!fs.existsSync(dir)) {
        resolve(null);
        return;
      }
    } catch (_) {
      resolve(null);
      return;
    }
    execFile('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 1500, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) {
        resolve(null);
        return;
      }
      const branch = String(stdout).trim();
      resolve(branch || null);
    });
  });
}

async function enrichProject(p, activeWorkspace) {
  let exists = false;
  try {
    exists = fs.existsSync(p.path) && fs.statSync(p.path).isDirectory();
  } catch (_) {
    exists = false;
  }
  const gitBranch = exists ? await getGitBranch(p.path) : null;
  return {
    name: p.name,
    path: p.path,
    exists,
    gitBranch,
    active: samePath(p.path, activeWorkspace),
  };
}

async function buildProjectInventory() {
  const activeWorkspace = settings.workspaceDir || process.cwd();
  const projects = await Promise.all(
    settings.workspaceProjects.map((p) => enrichProject(p, activeWorkspace))
  );
  return {
    activeWorkspace,
    activeWorktree: taskStore.getActiveWorktree(),
    projects,
  };
}

function readAuditLog(limit = 50) {
  try {
    if (!fs.existsSync(AUDIT_LOG_FILE)) return [];
    const raw = fs.readFileSync(AUDIT_LOG_FILE, 'utf8');
    if (!raw.trim()) return [];
    const lines = raw.split(/\r?\n/);
    const entries = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') entries.push(parsed);
      } catch (_) { /* skip malformed line */ }
    }
    entries.reverse();
    return entries.slice(0, limit);
  } catch (_) {
    return [];
  }
}

function clearAuditLog() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(AUDIT_LOG_FILE, '', 'utf8');
}

function initSettings() {
  const persisted = taskStore.getPersistedSettings();
  const envMin = parseEnvNumber('GB_MIN_INTERVAL_MS');
  const envJitter = parseEnvNumber('GB_JITTER_MS');
  const envDaily = parseEnvNumber('GB_DAILY_LIMIT');
  const envRemotePort = parseEnvNumber('GB_REMOTE_PORT');
  const envPrefix = process.env.GB_PROMPT_PREFIX !== undefined
    ? String(process.env.GB_PROMPT_PREFIX).trim()
    : undefined;
  const envWorkspace = (process.env.GB_WORKSPACE_DIR !== undefined && String(process.env.GB_WORKSPACE_DIR).trim() !== '')
    ? path.resolve(String(process.env.GB_WORKSPACE_DIR).trim())
    : undefined;
  const envTunnelToken = process.env.GB_TUNNEL_TOKEN !== undefined
    ? String(process.env.GB_TUNNEL_TOKEN).trim()
    : undefined;
  const envTunnelPublicUrl = process.env.GB_TUNNEL_PUBLIC_URL !== undefined
    ? normalizePublicUrl(String(process.env.GB_TUNNEL_PUBLIC_URL))
    : undefined;
  const envRemoteReadOnly = (process.env.GB_REMOTE_READONLY !== undefined && String(process.env.GB_REMOTE_READONLY).trim() !== '')
    ? String(process.env.GB_REMOTE_READONLY).trim() === '1'
    : undefined;
  const rawEnvMcpMode = process.env.GB_WORKSPACE_MCP_MODE !== undefined
    ? String(process.env.GB_WORKSPACE_MCP_MODE).trim().toLowerCase()
    : undefined;
  const envMcpMode = rawEnvMcpMode && SUPPORTED_WORKSPACE_MCP_MODES.includes(rawEnvMcpMode)
    ? rawEnvMcpMode
    : undefined;
  const envExtConnector = process.env.GB_EXTERNAL_CONNECTOR !== undefined
    ? normalizeConnectorMention(process.env.GB_EXTERNAL_CONNECTOR)
    : undefined;
  const rawEnvExtUrl = process.env.GB_EXTERNAL_CONNECTOR_URL !== undefined
    ? String(process.env.GB_EXTERNAL_CONNECTOR_URL).trim()
    : undefined;
  const envExtConnectorUrl = rawEnvExtUrl !== undefined
    ? (rawEnvExtUrl && isValidHttpUrl(rawEnvExtUrl) ? rawEnvExtUrl : '')
    : undefined;
  const rawEnvPrefixScope = process.env.GB_PREFIX_SCOPE !== undefined
    ? String(process.env.GB_PREFIX_SCOPE).trim().toLowerCase()
    : undefined;
  const envPrefixScope = rawEnvPrefixScope && SUPPORTED_PREFIX_SCOPES.includes(rawEnvPrefixScope)
    ? rawEnvPrefixScope
    : undefined;
  const envMaxConcurrency = parseEnvNumber('GB_MAX_CONCURRENCY');
  const envMaxPoolTabs = parseEnvNumber('GB_MAX_POOL_TABS');
  const rawEnvWbPref = process.env.GB_WORKER_BROWSER !== undefined
    ? String(process.env.GB_WORKER_BROWSER).trim().toLowerCase()
    : undefined;
  const envWbPref = rawEnvWbPref && SUPPORTED_BROWSER_PREFERENCES.includes(rawEnvWbPref)
    ? rawEnvWbPref
    : undefined;
  const envWbMinimized = (process.env.GB_WORKER_BROWSER_MINIMIZED !== undefined && String(process.env.GB_WORKER_BROWSER_MINIMIZED).trim() !== '')
    ? String(process.env.GB_WORKER_BROWSER_MINIMIZED).trim() !== '0'
    : undefined;
  const envWbKeepAlive = (process.env.GB_WORKER_BROWSER_KEEPALIVE !== undefined && String(process.env.GB_WORKER_BROWSER_KEEPALIVE).trim() !== '')
    ? String(process.env.GB_WORKER_BROWSER_KEEPALIVE).trim() === '1'
    : undefined;
  const envWbAutoLaunch = (process.env.GB_WORKER_BROWSER_AUTOLAUNCH !== undefined && String(process.env.GB_WORKER_BROWSER_AUTOLAUNCH).trim() !== '')
    ? String(process.env.GB_WORKER_BROWSER_AUTOLAUNCH).trim() === '1'
    : undefined;
  const envWbProfileDir = (process.env.GB_BROWSER_PROFILE_DIR !== undefined && String(process.env.GB_BROWSER_PROFILE_DIR).trim() !== '')
    ? path.resolve(String(process.env.GB_BROWSER_PROFILE_DIR).trim())
    : undefined;

  const pMin = Number(persisted.minIntervalMs);
  const pJitter = Number(persisted.jitterMs);
  const pDaily = Number(persisted.dailyLimit);
  const pPort = Number(persisted.remoteMcpPort);
  const pMaxConcurrency = Number(persisted.maxConcurrency);
  const pMaxPoolTabs = Number(persisted.maxPoolTabs);
  const pMcpMode = typeof persisted.workspaceMcpMode === 'string'
    ? persisted.workspaceMcpMode.trim().toLowerCase()
    : '';
  const pExtUrl = typeof persisted.externalConnectorUrl === 'string'
    ? persisted.externalConnectorUrl.trim()
    : '';
  const pPrefixScope = typeof persisted.prefixScope === 'string'
    ? persisted.prefixScope.trim().toLowerCase()
    : '';
  const pWbPref = typeof persisted.workerBrowserPreferred === 'string'
    ? persisted.workerBrowserPreferred.trim().toLowerCase()
    : '';
  const pWbProfileDir = (typeof persisted.workerBrowserProfileDir === 'string' && persisted.workerBrowserProfileDir.trim())
    ? path.resolve(persisted.workerBrowserProfileDir.trim())
    : '';

  return {
    defaultPromptPrefix: envPrefix !== undefined
      ? envPrefix
      : (typeof persisted.defaultPromptPrefix === 'string' ? persisted.defaultPromptPrefix.trim() : ''),
    workspaceMcpMode: envMcpMode !== undefined
      ? envMcpMode
      : (SUPPORTED_WORKSPACE_MCP_MODES.includes(pMcpMode) ? pMcpMode : 'builtin'),
    externalConnector: envExtConnector !== undefined
      ? envExtConnector
      : normalizeConnectorMention(typeof persisted.externalConnector === 'string' ? persisted.externalConnector : ''),
    externalConnectorUrl: envExtConnectorUrl !== undefined
      ? envExtConnectorUrl
      : (pExtUrl && isValidHttpUrl(pExtUrl) ? pExtUrl : ''),
    prefixScope: envPrefixScope !== undefined
      ? envPrefixScope
      : (SUPPORTED_PREFIX_SCOPES.includes(pPrefixScope) ? pPrefixScope : 'always'),
    minIntervalMs: envMin !== undefined
      ? Math.max(0, Math.round(envMin))
      : (persisted.minIntervalMs !== undefined && Number.isFinite(pMin) && pMin >= 0 ? Math.round(pMin) : 15000),
    jitterMs: envJitter !== undefined
      ? Math.max(0, Math.round(envJitter))
      : (persisted.jitterMs !== undefined && Number.isFinite(pJitter) && pJitter >= 0 ? Math.round(pJitter) : 15000),
    dailyLimit: envDaily !== undefined
      ? Math.max(0, Math.round(envDaily))
      : (persisted.dailyLimit !== undefined && Number.isFinite(pDaily) && pDaily >= 0 ? Math.round(pDaily) : 100),
    maxConcurrency: (envMaxConcurrency !== undefined && Number.isInteger(envMaxConcurrency) && envMaxConcurrency >= 1 && envMaxConcurrency <= 8)
      ? envMaxConcurrency
      : (Number.isInteger(pMaxConcurrency) && pMaxConcurrency >= 1 && pMaxConcurrency <= 8 ? pMaxConcurrency : 3),
    maxPoolTabs: (envMaxPoolTabs !== undefined && Number.isInteger(envMaxPoolTabs) && envMaxPoolTabs >= 1 && envMaxPoolTabs <= 12)
      ? envMaxPoolTabs
      : (Number.isInteger(pMaxPoolTabs) && pMaxPoolTabs >= 1 && pMaxPoolTabs <= 12 ? pMaxPoolTabs : 6),
    workerBrowserPreferred: envWbPref !== undefined
      ? envWbPref
      : (SUPPORTED_BROWSER_PREFERENCES.includes(pWbPref) ? pWbPref : 'auto'),
    workerBrowserMinimized: envWbMinimized !== undefined
      ? envWbMinimized
      : (typeof persisted.workerBrowserMinimized === 'boolean' ? persisted.workerBrowserMinimized : true),
    workerBrowserKeepAlive: envWbKeepAlive !== undefined
      ? envWbKeepAlive
      : (typeof persisted.workerBrowserKeepAlive === 'boolean' ? persisted.workerBrowserKeepAlive : false),
    workerBrowserAutoLaunch: envWbAutoLaunch !== undefined
      ? envWbAutoLaunch
      : (typeof persisted.workerBrowserAutoLaunch === 'boolean' ? persisted.workerBrowserAutoLaunch : false),
    workerBrowserProfileDir: envWbProfileDir !== undefined
      ? envWbProfileDir
      : pWbProfileDir,
    workspaceDir: envWorkspace !== undefined
      ? envWorkspace
      : (typeof persisted.workspaceDir === 'string' && persisted.workspaceDir.trim()
        ? path.resolve(persisted.workspaceDir.trim())
        : process.cwd()),
    remoteMcpPort: (envRemotePort !== undefined && Number.isInteger(envRemotePort) && envRemotePort >= 1 && envRemotePort <= 65535)
      ? envRemotePort
      : (Number.isInteger(pPort) && pPort >= 1 && pPort <= 65535 ? pPort : 8766),
    remoteMcpReadOnly: envRemoteReadOnly !== undefined
      ? envRemoteReadOnly
      : (typeof persisted.remoteMcpReadOnly === 'boolean' ? persisted.remoteMcpReadOnly : false),
    workspaceProjects: normalizePersistedProjects(persisted.workspaceProjects),
    tunnelToken: envTunnelToken !== undefined
      ? envTunnelToken
      : (typeof persisted.tunnelToken === 'string' ? persisted.tunnelToken.trim() : ''),
    tunnelPublicUrl: envTunnelPublicUrl !== undefined
      ? envTunnelPublicUrl
      : normalizePublicUrl(typeof persisted.tunnelPublicUrl === 'string' ? persisted.tunnelPublicUrl : ''),
  };
}

const settings = initSettings();
if (
  (process.env.GB_REMOTE_READONLY !== undefined && String(process.env.GB_REMOTE_READONLY).trim() !== '') ||
  (process.env.GB_WORKSPACE_MCP_MODE !== undefined && String(process.env.GB_WORKSPACE_MCP_MODE).trim() !== '') ||
  process.env.GB_EXTERNAL_CONNECTOR !== undefined ||
  (process.env.GB_PREFIX_SCOPE !== undefined && String(process.env.GB_PREFIX_SCOPE).trim() !== '') ||
  (process.env.GB_MAX_CONCURRENCY !== undefined && String(process.env.GB_MAX_CONCURRENCY).trim() !== '') ||
  (process.env.GB_MAX_POOL_TABS !== undefined && String(process.env.GB_MAX_POOL_TABS).trim() !== '') ||
  (process.env.GB_WORKER_BROWSER !== undefined && String(process.env.GB_WORKER_BROWSER).trim() !== '') ||
  (process.env.GB_WORKER_BROWSER_KEEPALIVE !== undefined && String(process.env.GB_WORKER_BROWSER_KEEPALIVE).trim() !== '') ||
  (process.env.GB_WORKER_BROWSER_AUTOLAUNCH !== undefined && String(process.env.GB_WORKER_BROWSER_AUTOLAUNCH).trim() !== '')
) {
  taskStore.updateSettings(settings);
}

function publicSettings() {
  return {
    defaultPromptPrefix: settings.defaultPromptPrefix,
    workspaceMcpMode: settings.workspaceMcpMode,
    externalConnector: settings.externalConnector || '',
    externalConnectorUrl: settings.externalConnectorUrl || '',
    prefixScope: settings.prefixScope,
    minIntervalMs: settings.minIntervalMs,
    jitterMs: settings.jitterMs,
    dailyLimit: settings.dailyLimit,
    maxConcurrency: settings.maxConcurrency,
    maxPoolTabs: settings.maxPoolTabs,
    workerBrowserPreferred: settings.workerBrowserPreferred,
    workerBrowserMinimized: !!settings.workerBrowserMinimized,
    workerBrowserKeepAlive: !!settings.workerBrowserKeepAlive,
    workerBrowserAutoLaunch: !!settings.workerBrowserAutoLaunch,
    workerBrowserProfileDir: settings.workerBrowserProfileDir || '',
    effectiveWorkerBrowserProfileDir: resolveWorkerBrowserProfileDir(settings.workerBrowserProfileDir),
    workspaceDir: settings.workspaceDir,
    remoteMcpPort: settings.remoteMcpPort,
    remoteMcpReadOnly: !!settings.remoteMcpReadOnly,
    workspaceProjects: settings.workspaceProjects.map((p) => ({ name: p.name, path: p.path })),
    hasTunnelToken: !!settings.tunnelToken,
    tunnelPublicUrl: settings.tunnelPublicUrl || '',
  };
}

function broadcastWelcomeToExtensions() {
  const msg = JSON.stringify({
    type: 'welcome',
    version: VERSION,
    heartbeatMs: HEARTBEAT_MS,
    maxConcurrency: settings.maxConcurrency,
    maxPoolTabs: settings.maxPoolTabs,
    pacing: {
      minIntervalMs: settings.minIntervalMs,
      jitterMs: settings.jitterMs,
      dailyLimit: settings.dailyLimit,
    },
  });
  for (const session of state.sessions.values()) {
    if (session.ws && !session.ws.closed) {
      try { session.ws.sendText(msg); } catch (_) { /* ignore */ }
    }
  }
}

function applyConfigPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: { code: 'INVALID_CONFIG', message: '请求体必须是 JSON 对象' } };
  }
  const next = { ...settings };

  if ('defaultPromptPrefix' in body) {
    if (body.defaultPromptPrefix !== null && typeof body.defaultPromptPrefix !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'defaultPromptPrefix 必须是字符串' } };
    }
    const s = body.defaultPromptPrefix == null ? '' : body.defaultPromptPrefix.trim();
    if (s.length > 2000) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'defaultPromptPrefix 长度不能超过 2000 字符' } };
    }
    next.defaultPromptPrefix = s;
  }

  if ('workspaceMcpMode' in body) {
    if (typeof body.workspaceMcpMode !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workspaceMcpMode 必须是 builtin / external / none' } };
    }
    const mode = body.workspaceMcpMode.trim().toLowerCase();
    if (!SUPPORTED_WORKSPACE_MCP_MODES.includes(mode)) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workspaceMcpMode 必须是 builtin / external / none' } };
    }
    next.workspaceMcpMode = mode;
  }

  if ('externalConnector' in body) {
    if (body.externalConnector !== null && typeof body.externalConnector !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'externalConnector 必须是字符串' } };
    }
    const raw = body.externalConnector == null ? '' : body.externalConnector.trim();
    if (raw.length > 200 || /[\r\n\0]/.test(raw)) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'externalConnector 长度不能超过 200 字符且不能包含换行或控制字符' } };
    }
    next.externalConnector = normalizeConnectorMention(raw);
  }

  if ('externalConnectorUrl' in body) {
    if (body.externalConnectorUrl !== null && typeof body.externalConnectorUrl !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'externalConnectorUrl 必须是字符串' } };
    }
    const raw = body.externalConnectorUrl == null ? '' : body.externalConnectorUrl.trim();
    if (raw) {
      if (raw.length > 2000 || !isValidHttpUrl(raw)) {
        return { ok: false, error: { code: 'INVALID_CONFIG', message: 'externalConnectorUrl 必须是合法的 http:// 或 https:// 地址' } };
      }
      next.externalConnectorUrl = raw;
    } else {
      next.externalConnectorUrl = '';
    }
  }

  if ('prefixScope' in body) {
    if (typeof body.prefixScope !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'prefixScope 必须是 always 或 coding' } };
    }
    const scope = body.prefixScope.trim().toLowerCase();
    if (!SUPPORTED_PREFIX_SCOPES.includes(scope)) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'prefixScope 必须是 always 或 coding' } };
    }
    next.prefixScope = scope;
  }

  if ('minIntervalMs' in body) {
    const n = Number(body.minIntervalMs);
    if (typeof body.minIntervalMs === 'boolean' || body.minIntervalMs === null || body.minIntervalMs === '' || !Number.isFinite(n) || n < 0 || n > 3600000) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'minIntervalMs 必须是 0..3600000 的数字' } };
    }
    next.minIntervalMs = Math.round(n);
  }

  if ('jitterMs' in body) {
    const n = Number(body.jitterMs);
    if (typeof body.jitterMs === 'boolean' || body.jitterMs === null || body.jitterMs === '' || !Number.isFinite(n) || n < 0 || n > 3600000) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'jitterMs 必须是 0..3600000 的数字' } };
    }
    next.jitterMs = Math.round(n);
  }

  if ('dailyLimit' in body) {
    const n = Number(body.dailyLimit);
    if (typeof body.dailyLimit === 'boolean' || body.dailyLimit === null || body.dailyLimit === '' || !Number.isFinite(n) || n < 0 || n > 100000) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'dailyLimit 必须是 0..100000 的数字（0 表示不限）' } };
    }
    next.dailyLimit = Math.round(n);
  }

  if ('maxConcurrency' in body) {
    const n = Number(body.maxConcurrency);
    if (typeof body.maxConcurrency === 'boolean' || body.maxConcurrency === null || body.maxConcurrency === '' || !Number.isInteger(n) || n < 1 || n > 8) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'maxConcurrency 必须是 1..8 的整数' } };
    }
    next.maxConcurrency = n;
  }

  if ('maxPoolTabs' in body) {
    const n = Number(body.maxPoolTabs);
    if (typeof body.maxPoolTabs === 'boolean' || body.maxPoolTabs === null || body.maxPoolTabs === '' || !Number.isInteger(n) || n < 1 || n > 12) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'maxPoolTabs 必须是 1..12 的整数' } };
    }
    next.maxPoolTabs = n;
  }

  if ('workerBrowserPreferred' in body) {
    if (typeof body.workerBrowserPreferred !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: `workerBrowserPreferred 必须是 ${SUPPORTED_BROWSER_PREFERENCES.join(' / ')}` } };
    }
    const pref = body.workerBrowserPreferred.trim().toLowerCase();
    if (!SUPPORTED_BROWSER_PREFERENCES.includes(pref)) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: `workerBrowserPreferred 必须是 ${SUPPORTED_BROWSER_PREFERENCES.join(' / ')}` } };
    }
    next.workerBrowserPreferred = pref;
  }

  if ('workerBrowserMinimized' in body) {
    if (typeof body.workerBrowserMinimized !== 'boolean') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workerBrowserMinimized 必须是布尔值' } };
    }
    next.workerBrowserMinimized = body.workerBrowserMinimized;
  }

  if ('workerBrowserKeepAlive' in body) {
    if (typeof body.workerBrowserKeepAlive !== 'boolean') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workerBrowserKeepAlive 必须是布尔值' } };
    }
    next.workerBrowserKeepAlive = body.workerBrowserKeepAlive;
  }

  if ('workerBrowserAutoLaunch' in body) {
    if (typeof body.workerBrowserAutoLaunch !== 'boolean') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workerBrowserAutoLaunch 必须是布尔值' } };
    }
    next.workerBrowserAutoLaunch = body.workerBrowserAutoLaunch;
  }

  if ('workerBrowserProfileDir' in body) {
    if (body.workerBrowserProfileDir !== null && typeof body.workerBrowserProfileDir !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workerBrowserProfileDir 必须是字符串' } };
    }
    const raw = body.workerBrowserProfileDir == null ? '' : body.workerBrowserProfileDir.trim();
    if (raw.length > 2000 || /[\r\n\0]/.test(raw)) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workerBrowserProfileDir 路径无效或过长' } };
    }
    next.workerBrowserProfileDir = raw ? path.resolve(raw) : '';
  }

  if ('workspaceDir' in body) {
    if (body.workspaceDir !== null && typeof body.workspaceDir !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workspaceDir 必须是字符串' } };
    }
    const raw = body.workspaceDir == null ? '' : body.workspaceDir.trim();
    if (raw.length > 2000) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'workspaceDir 路径过长' } };
    }
    next.workspaceDir = raw ? path.resolve(raw) : process.cwd();
  }

  if ('remoteMcpPort' in body) {
    const n = Number(body.remoteMcpPort);
    if (typeof body.remoteMcpPort === 'boolean' || body.remoteMcpPort === null || body.remoteMcpPort === '' || !Number.isInteger(n) || n < 1 || n > 65535) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'remoteMcpPort 必须是 1..65535 的整数' } };
    }
    next.remoteMcpPort = n;
  }

  if ('remoteMcpReadOnly' in body) {
    if (typeof body.remoteMcpReadOnly !== 'boolean') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'remoteMcpReadOnly 必须是布尔值' } };
    }
    next.remoteMcpReadOnly = body.remoteMcpReadOnly;
  }

  if ('workspaceProjects' in body) {
    const checked = validateWorkspaceProjects(body.workspaceProjects);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
    next.workspaceProjects = checked.projects;
  }

  if ('tunnelToken' in body) {
    if (body.tunnelToken !== null && typeof body.tunnelToken !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'tunnelToken 必须是字符串' } };
    }
    const raw = body.tunnelToken == null ? '' : body.tunnelToken.trim();
    if (raw.length > 4096) {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'tunnelToken 长度过长' } };
    }
    next.tunnelToken = raw;
  }

  if ('tunnelPublicUrl' in body) {
    if (body.tunnelPublicUrl !== null && typeof body.tunnelPublicUrl !== 'string') {
      return { ok: false, error: { code: 'INVALID_CONFIG', message: 'tunnelPublicUrl 必须是字符串' } };
    }
    const raw = body.tunnelPublicUrl == null ? '' : body.tunnelPublicUrl.trim();
    if (raw) {
      const normalized = normalizePublicUrl(raw);
      if (!normalized) {
        return { ok: false, error: { code: 'INVALID_CONFIG', message: 'tunnelPublicUrl 必须是合法的 https:// 或 http:// 地址' } };
      }
      next.tunnelPublicUrl = normalized;
    } else {
      next.tunnelPublicUrl = '';
    }
  }

  Object.assign(settings, next);
  taskStore.updateSettings(settings);
  if ('workerBrowserKeepAlive' in body) {
    browserManager.setKeepAlive(settings.workerBrowserKeepAlive);
  }
  broadcastWelcomeToExtensions();
  schedulePump(0);

  return { ok: true, data: publicSettings() };
}

// ---------------------------------------------------------------------------
// Safe External MCP Connector Auto-Discovery (ZERO secret/token/env/header reads)
// ---------------------------------------------------------------------------
const SENSITIVE_ARG_FLAGS = new Set([
  '-h', '--header', '--headers', '--token', '--api-key', '--apikey',
  '--auth', '--authorization', '--secret', '--password', '-e', '--env',
]);

function sanitizeLoopbackEndpoint(rawCandidate) {
  if (typeof rawCandidate !== 'string' || !rawCandidate.trim()) return null;
  let candidate = rawCandidate.trim();
  if (!/^https?:\/\//i.test(candidate)) {
    const m = candidate.match(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:\/[^\s"'?#]*)?/i);
    if (!m) return null;
    candidate = m[0];
  }
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      return null;
    }
    if (u.port) {
      const p = Number(u.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
    }
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';

    let rawSegs = (u.pathname || '/').split('/').filter(Boolean);
    if (rawSegs[0] === 's' && rawSegs.length >= 2) {
      rawSegs = rawSegs.slice(2);
    }
    const safeSegs = [];
    for (const seg of rawSegs) {
      if (/^[a-f0-9]{16,}$/i.test(seg) || /^[A-Za-z0-9_-]{24,}$/.test(seg)) {
        continue;
      }
      safeSegs.push(seg);
    }
    const cleanPath = safeSegs.length ? ('/' + safeSegs.join('/')) : '/';
    return u.origin + cleanPath;
  } catch (_) {
    return null;
  }
}

function extractSafeLoopbackUrlFromServerEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  for (const field of ['url', 'serverUrl', 'httpUrl']) {
    if (typeof entry[field] === 'string') {
      const clean = sanitizeLoopbackEndpoint(entry[field]);
      if (clean) return clean;
    }
  }
  if (Array.isArray(entry.args)) {
    let skipNext = false;
    for (const arg of entry.args) {
      if (typeof arg !== 'string') {
        skipNext = false;
        continue;
      }
      const trimmed = arg.trim();
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (SENSITIVE_ARG_FLAGS.has(trimmed.toLowerCase())) {
        skipNext = true;
        continue;
      }
      if (/^--(?:header|token|api[-_]?key|auth|secret|password|env)=/i.test(trimmed)) {
        continue;
      }
      const clean = sanitizeLoopbackEndpoint(trimmed);
      if (clean) return clean;
    }
  }
  return null;
}

function collectMcpServerMapsFromJson(parsed, source) {
  const maps = [];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return maps;
  if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
    maps.push(parsed.mcpServers);
  }
  if (source === 'claude' && parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)) {
    for (const projVal of Object.values(parsed.projects)) {
      if (projVal && typeof projVal === 'object' && !Array.isArray(projVal) &&
          projVal.mcpServers && typeof projVal.mcpServers === 'object' && !Array.isArray(projVal.mcpServers)) {
        maps.push(projVal.mcpServers);
      }
    }
  }
  return maps;
}

function probeTcpConnect(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const sock = new net.Socket();
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (_) { /* ignore */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    try {
      sock.connect(port, host);
    } catch (_) {
      done(false);
    }
  });
}

async function probeLocalEndpointReachable(endpointUrl, timeoutMs = 600) {
  if (!endpointUrl) return false;
  let parsedUrl;
  try {
    parsedUrl = new URL(endpointUrl);
  } catch (_) {
    return false;
  }
  const t0 = Date.now();
  try {
    const res = await fetch(endpointUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res && res.body) {
      try { res.body.cancel(); } catch (_) { /* ignore */ }
    }
    return res.status >= 100;
  } catch (e) {
    const code = (e && e.cause && e.cause.code) || (e && e.code) || '';
    if (code === 'ECONNREFUSED') return false;
    const remaining = Math.max(120, timeoutMs - (Date.now() - t0));
    const port = parsedUrl.port ? Number(parsedUrl.port) : (parsedUrl.protocol === 'https:' ? 443 : 80);
    const host = parsedUrl.hostname === '[::1]' ? '::1' : parsedUrl.hostname;
    return probeTcpConnect(host, port, Math.min(remaining, 400));
  }
}

async function detectLocalMcpConnectors() {
  const homeDir = (process.env.GB_TARGET_HOME && path.resolve(process.env.GB_TARGET_HOME))
    || process.env.HOME
    || process.env.USERPROFILE
    || os.homedir();

  const candidateFiles = [
    { source: 'antigravity', filePath: path.join(homeDir, '.gemini', 'config', 'mcp_config.json') },
    { source: 'antigravity', filePath: path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json') },
    { source: 'cursor', filePath: path.join(homeDir, '.cursor', 'mcp.json') },
    { source: 'claude', filePath: path.join(homeDir, '.claude.json') },
  ];

  const byName = new Map();
  for (const { source, filePath } of candidateFiles) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw.trim()) continue;
      const parsed = JSON.parse(raw);
      const serverMaps = collectMcpServerMapsFromJson(parsed, source);
      for (const serverMap of serverMaps) {
        for (const [rawKey, entry] of Object.entries(serverMap)) {
          if (typeof rawKey !== 'string') continue;
          const cleanName = rawKey.trim().replace(/^@+/, '');
          if (!cleanName || cleanName.length > 80 || /[\s\r\n\0]/.test(cleanName)) continue;
          if (cleanName.toLowerCase().startsWith('gemini-bridge')) continue;
          const endpoint = extractSafeLoopbackUrlFromServerEntry(entry);
          if (!byName.has(cleanName)) {
            byName.set(cleanName, {
              name: cleanName,
              mention: '@' + cleanName,
              source,
              endpoint: endpoint || null,
            });
          } else {
            const prev = byName.get(cleanName);
            if (!prev.endpoint && endpoint) {
              prev.endpoint = endpoint;
            }
          }
        }
      }
    } catch (_) {
      // Ignore unreadable or malformed external config file
    }
  }

  const items = Array.from(byName.values());
  const detected = await Promise.all(
    items.map(async (item) => ({
      name: item.name,
      mention: item.mention,
      source: item.source,
      endpoint: item.endpoint,
      reachable: item.endpoint ? await probeLocalEndpointReachable(item.endpoint, 600) : false,
    }))
  );

  return {
    detected,
    presets: [...CONNECTOR_PRESETS],
  };
}

// ---------------------------------------------------------------------------
// Built-in Workspace MCP child process manager
// ---------------------------------------------------------------------------
function loadOrCreateRemoteToken() {
  if (process.env.GB_REMOTE_TOKEN && String(process.env.GB_REMOTE_TOKEN).trim()) {
    return String(process.env.GB_REMOTE_TOKEN).trim();
  }
  try {
    if (fs.existsSync(REMOTE_TOKEN_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(REMOTE_TOKEN_FILE, 'utf8'));
      if (parsed && typeof parsed.token === 'string' && parsed.token.trim()) {
        return parsed.token.trim();
      }
    }
  } catch (_) { /* regenerate below */ }

  const token = crypto.randomBytes(12).toString('hex');
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const payload = JSON.stringify({ token, createdAt: Date.now() }, null, 2);
    const tmp = REMOTE_TOKEN_FILE + '.tmp';
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, REMOTE_TOKEN_FILE);
    } catch (_) {
      fs.writeFileSync(REMOTE_TOKEN_FILE, payload, 'utf8');
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (__) { /* ignore */ }
    }
  } catch (e) {
    log('failed to write remote-mcp.json', e && e.message);
  }
  return token;
}

const remoteMcp = {
  proc: null,
  port: null,
  startedAt: null,
  lastExitCode: null,
  lastError: null,
  startPromise: null,
};

const tunnelManager = new TunnelManager({ stateDir: STATE_DIR, log: (...a) => log(...a) });
const browserManager = createBrowserManager({
  extensionDir: path.join(ROOT, 'extension'),
  port: PORT,
  getSettings: () => settings,
  log: (...a) => log(...a),
});

function isRemoteMcpRunning() {
  return !!(remoteMcp.proc && remoteMcp.proc.exitCode === null && remoteMcp.proc.signalCode === null && !remoteMcp.proc.killed);
}

function getRemoteMcpStatus() {
  const running = isRemoteMcpRunning();
  const host = '127.0.0.1';
  const port = running && remoteMcp.port ? remoteMcp.port : settings.remoteMcpPort;
  const token = loadOrCreateRemoteToken();
  const workspaceDir = settings.workspaceDir || process.cwd();
  const activeWorktree = taskStore.getActiveWorktree();
  const blockingReadOnlyTask = taskStore.getBlockingReadOnlyTask(activeWorktree || workspaceDir);
  const tunnel = tunnelManager.getStatus({
    mcpToken: token,
    tunnelToken: settings.tunnelToken,
    tunnelPublicUrl: settings.tunnelPublicUrl,
  });
  const oauthBase = tunnel.publicBaseUrl || `http://${host}:${port}`;
  return {
    running,
    pid: running && remoteMcp.proc ? remoteMcp.proc.pid : null,
    port,
    host,
    endpointUrl: `http://${host}:${port}/mcp`,
    secretPathUrl: `http://${host}:${port}/s/${token}/mcp`,
    token,
    workspaceDir,
    activeWorktree,
    readOnly: !!settings.remoteMcpReadOnly,
    activeTaskReadOnly: !!blockingReadOnlyTask,
    effectiveReadOnly: Boolean(settings.remoteMcpReadOnly || blockingReadOnlyTask),
    blockingReadOnlyTaskId: blockingReadOnlyTask ? blockingReadOnlyTask.taskId : null,
    oauthSupported: true,
    oauthDiscoveryUrl: `${oauthBase}/.well-known/oauth-protected-resource`,
    cloudflaredCmd: settings.tunnelToken
      ? 'cloudflared tunnel run --token <YOUR_TUNNEL_TOKEN>'
      : `cloudflared tunnel --url http://${host}:${port}`,
    tunnel,
  };
}

async function probeRemoteMcpHealth(port) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ctrl.signal });
    return res.status === 200;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function stopRemoteMcp() {
  const proc = remoteMcp.proc;
  if (!proc) {
    remoteMcp.port = null;
    remoteMcp.startedAt = null;
    return;
  }
  remoteMcp.proc = null;
  remoteMcp.port = null;
  remoteMcp.startedAt = null;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    let settled = false;
    let t1 = null;
    let t2 = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (t1) clearTimeout(t1);
      if (t2) clearTimeout(t2);
      resolve();
    };
    proc.once('exit', finish);
    proc.once('close', finish);
    try {
      proc.kill('SIGTERM');
    } catch (_) {
      finish();
      return;
    }
    t1 = setTimeout(() => {
      if (!settled) {
        try { proc.kill('SIGKILL'); } catch (_) { /* ignore */ }
      }
    }, 1500);
    t2 = setTimeout(finish, 2500);
  });
}

function killRemoteMcpSync() {
  const proc = remoteMcp.proc;
  remoteMcp.proc = null;
  remoteMcp.port = null;
  remoteMcp.startedAt = null;
  if (proc && proc.exitCode === null && proc.signalCode === null && !proc.killed) {
    try { proc.kill(); } catch (_) { /* ignore */ }
  }
}

async function startRemoteMcp() {
  if (isRemoteMcpRunning()) {
    return { status: 200, body: { ok: true, data: getRemoteMcpStatus() } };
  }
  if (remoteMcp.startPromise) {
    return remoteMcp.startPromise;
  }

  remoteMcp.startPromise = (async () => {
    if (!fs.existsSync(REMOTE_MCP_SCRIPT)) {
      return {
        status: 500,
        body: { ok: false, error: { code: 'REMOTE_MCP_MISSING', message: '未找到 Workspace MCP 脚本: ' + REMOTE_MCP_SCRIPT } },
      };
    }

    loadOrCreateRemoteToken();
    const port = settings.remoteMcpPort;
    const workspaceDir = settings.workspaceDir || process.cwd();
    const childEnv = {
      ...process.env,
      GB_REMOTE_HOST: '127.0.0.1',
      GB_REMOTE_PORT: String(port),
      GB_STATE_DIR: STATE_DIR,
      GB_WORKSPACE_DIR: workspaceDir,
    };
    delete childEnv.GB_REMOTE_READONLY;

    remoteMcp.lastExitCode = null;
    remoteMcp.lastError = null;

    let child;
    try {
      child = spawn(process.execPath, [REMOTE_MCP_SCRIPT], {
        env: childEnv,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (e) {
      remoteMcp.lastError = String((e && e.message) || e);
      return {
        status: 500,
        body: { ok: false, error: { code: 'REMOTE_MCP_START_FAILED', message: '启动 Workspace MCP 失败: ' + remoteMcp.lastError } },
      };
    }

    remoteMcp.proc = child;
    remoteMcp.port = port;
    remoteMcp.startedAt = Date.now();

    child.on('error', (err) => {
      remoteMcp.lastError = String((err && err.message) || err);
      if (remoteMcp.proc === child) {
        remoteMcp.proc = null;
        remoteMcp.port = null;
        remoteMcp.startedAt = null;
      }
      log('remote-mcp error:', remoteMcp.lastError);
    });
    child.on('exit', (code, signal) => {
      remoteMcp.lastExitCode = code;
      if (remoteMcp.proc === child) {
        remoteMcp.proc = null;
        remoteMcp.port = null;
        remoteMcp.startedAt = null;
      }
      log(`remote-mcp exited (code=${code}, signal=${signal})`);
    });

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (remoteMcp.proc !== child || !isRemoteMcpRunning()) {
        return {
          status: 500,
          body: {
            ok: false,
            error: {
              code: 'REMOTE_MCP_START_FAILED',
              message: `Workspace MCP 进程提前退出 (code=${remoteMcp.lastExitCode ?? 'unknown'}${remoteMcp.lastError ? ', ' + remoteMcp.lastError : ''})`,
            },
          },
        };
      }
      if (await probeRemoteMcpHealth(port)) {
        log(`remote-mcp started on 127.0.0.1:${port} (pid=${child.pid})`);
        return { status: 200, body: { ok: true, data: getRemoteMcpStatus() } };
      }
      await sleep(100);
    }

    await stopRemoteMcp();
    return {
      status: 500,
      body: {
        ok: false,
        error: {
          code: 'REMOTE_MCP_START_TIMEOUT',
          message: `等待 Workspace MCP 健康检查超时 (http://127.0.0.1:${port}/health)`,
        },
      },
    };
  })();

  try {
    return await remoteMcp.startPromise;
  } finally {
    remoteMcp.startPromise = null;
  }
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function localDateKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// ---------------------------------------------------------------------------
// Multi-Session & Multi-Slot Extension Pool, Concurrency & Pacing State
// ---------------------------------------------------------------------------
const state = {
  sessions: new Map(), // sessionId -> ExtSession
  wsToSession: new Map(), // ws -> ExtSession
  sessionSeq: 0,
  queue: [],
  activeWorkerJobs: new Map(), // workerId -> jobId (serializes same-worker tasks while parallelizing distinct workers)
  autoLaunchInFlight: false,
  lastAutoLaunchAttemptAt: 0,
  lastAskStartedAt: 0,
  lastAskFinishedAt: 0,
  asksCompleted: 0,
  dailyDate: localDateKey(),
  dailyAsks: 0,
};

let pumpTimer = null;

function schedulePump(delayMs = 0) {
  const ms = Math.max(0, Math.round(delayMs));
  if (ms === 0) {
    if (pumpTimer) {
      clearTimeout(pumpTimer);
      pumpTimer = null;
    }
    queueMicrotask(() => pump());
    return;
  }
  if (pumpTimer) return;
  pumpTimer = setTimeout(() => {
    pumpTimer = null;
    pump();
  }, ms);
  if (pumpTimer.unref) pumpTimer.unref();
}

function getInFlightAskCount() {
  let count = 0;
  for (const s of state.sessions.values()) {
    for (const jobInfo of s.inFlightJobs.values()) {
      if (jobInfo.cmd === 'ask') count += 1;
    }
  }
  return count;
}

function refreshDailyCounter() {
  const today = localDateKey();
  if (state.dailyDate !== today) {
    state.dailyDate = today;
    state.dailyAsks = 0;
  }
}

function dailyQuotaExceeded() {
  refreshDailyCounter();
  return settings.dailyLimit > 0 && (state.dailyAsks + getInFlightAskCount()) >= settings.dailyLimit;
}

function computeNextPacingReadyAt(finishedAt) {
  if (!finishedAt || (settings.minIntervalMs <= 0 && settings.jitterMs <= 0)) return 0;
  const gap = settings.minIntervalMs + (settings.jitterMs > 0 ? Math.floor(Math.random() * (settings.jitterMs + 1)) : 0);
  return finishedAt + gap;
}

function computeLaunchStaggerMs() {
  if (settings.minIntervalMs <= 1000) {
    return 0;
  }
  const base = Math.min(settings.minIntervalMs, 3500);
  const maxJit = Math.min(Math.max(0, settings.jitterMs), 1500);
  const jit = maxJit > 0 ? Math.floor(Math.random() * (maxJit + 1)) : 0;
  return base + jit;
}

function getJobWorkerId(job) {
  if (!job) return null;
  const metaWid = job.meta && typeof job.meta.workerId === 'string' && job.meta.workerId.trim()
    ? job.meta.workerId.trim()
    : '';
  if (metaWid) return metaWid;
  const payloadWid = job.payload && typeof job.payload.workerId === 'string' && job.payload.workerId.trim()
    ? job.payload.workerId.trim()
    : '';
  return payloadWid || null;
}

function isSharedTabSyncAsk(job) {
  if (!job || job.cmd !== 'ask') return false;
  if (getJobWorkerId(job)) return false;
  const p = job.payload || {};
  if (p.newChat === true || p.newTab === true || p.isolateTab === true) return false;
  if (typeof p.chatUrl === 'string' && p.chatUrl.trim()) return false;
  return true;
}

function getSessionMaxConcurrency(session) {
  if (!session || !session.tabPool) return 1;
  return clamp(Number(settings.maxConcurrency) || 3, 1, 8);
}

function syncSessionLegacyFields(session) {
  if (!session) return;
  const firstActive = session.activeTasks.values().next().value || null;
  session.current = firstActive;
  session.busy = session.inFlightJobs.size > 0 || session.activeTasks.size > 0;
}

function normalizeAvailableProvidersList(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const p of raw) {
    const norm = normalizeProvider(p, null);
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

function failSessionActiveTasks(session, code, message) {
  if (!session) return;
  const activeEntries = Array.from(session.activeTasks.values());
  session.activeTasks.clear();
  const pendingEntries = Array.from(session.pendingDirectCmds.values());
  session.pendingDirectCmds.clear();
  syncSessionLegacyFields(session);
  for (const cur of activeEntries) {
    try { cur.resolve({ ok: false, error: { code, message } }); } catch (_) { /* ignore */ }
  }
  for (const cur of pendingEntries) {
    try { cur.resolve({ ok: false, error: { code, message } }); } catch (_) { /* ignore */ }
  }
}

function handleExtMessage(ws, msg) {
  if (!msg || typeof msg !== 'object') return;
  const session = state.wsToSession.get(ws);
  if (!session) return;

  if (msg.type === 'hello') {
    const incomingSid = (typeof msg.sessionId === 'string' && msg.sessionId.trim())
      ? msg.sessionId.trim().slice(0, 128)
      : null;

    if (incomingSid && incomingSid !== session.sessionId) {
      const prevSameId = state.sessions.get(incomingSid);
      if (prevSameId && prevSameId !== session) {
        failSessionActiveTasks(prevSameId, 'EXTENSION_RECONNECTED', '同会话扩展已重新连接，当前命令被中断，请重试');
        state.sessions.delete(incomingSid);
        state.wsToSession.delete(prevSameId.ws);
        try { prevSameId.ws.close(1000, 'replaced by same sessionId'); } catch (_) { /* ignore */ }
      }
      state.sessions.delete(session.sessionId);
      session.sessionId = incomingSid;
      session.explicitSessionId = true;
      state.sessions.set(incomingSid, session);
    } else if (incomingSid && incomingSid === session.sessionId) {
      session.explicitSessionId = true;
    }

    const providers = normalizeAvailableProvidersList(msg.availableProviders);
    if (providers !== null) {
      session.availableProviders = providers;
    }

    session.tabPool = Boolean(msg.tabPool);
    if (Number.isInteger(msg.maxPoolTabs) && msg.maxPoolTabs >= 1) {
      session.maxPoolTabs = msg.maxPoolTabs;
    }
    if (msg.busyTabCount !== undefined && Number.isFinite(Number(msg.busyTabCount))) {
      session.busyTabCount = Math.max(0, Math.round(Number(msg.busyTabCount)));
    }
    if (msg.managedTabCount !== undefined && Number.isFinite(Number(msg.managedTabCount))) {
      session.managedTabCount = Math.max(0, Math.round(Number(msg.managedTabCount)));
    }

    session.hello = {
      version: msg.version,
      ua: msg.ua,
      at: Date.now(),
      role: msg.role,
      sessionId: session.sessionId,
      tabPool: session.tabPool,
      ...(msg.maxPoolTabs !== undefined ? { maxPoolTabs: session.maxPoolTabs } : {}),
      ...(msg.busyTabCount !== undefined ? { busyTabCount: session.busyTabCount } : {}),
      ...(msg.managedTabCount !== undefined ? { managedTabCount: session.managedTabCount } : {}),
      ...(session.availableProviders !== null ? { availableProviders: session.availableProviders } : {}),
    };
    log(`extension hello: sessionId=${session.sessionId} version=${msg.version || 'unknown'} tabPool=${session.tabPool} providers=${session.availableProviders ? session.availableProviders.join(',') : '*'}`);
    schedulePump(0);
    return;
  }

  if (msg.type === 'result') {
    const cur = session.activeTasks.get(msg.id) || session.pendingDirectCmds.get(msg.id);
    if (!cur) return;
    session.activeTasks.delete(msg.id);
    session.pendingDirectCmds.delete(msg.id);
    syncSessionLegacyFields(session);
    cur.resolve(
      msg.ok
        ? { ok: true, data: msg.data }
        : { ok: false, error: msg.error || { code: 'EXTENSION_ERROR', message: '扩展返回失败' } }
    );
    return;
  }

  if (msg.type === 'event') {
    if (msg.event === 'session.providers') {
      const rawList = (msg.data && Array.isArray(msg.data.availableProviders))
        ? msg.data.availableProviders
        : (Array.isArray(msg.availableProviders) ? msg.availableProviders : null);
      const providers = normalizeAvailableProvidersList(rawList);
      if (providers !== null) {
        session.availableProviders = providers;
        if (session.hello) session.hello.availableProviders = providers;
        schedulePump(0);
      }
      return;
    }

    if (msg.event === 'session.tabs') {
      const rawData = (msg.data && typeof msg.data === 'object') ? msg.data : msg;
      if (rawData.busyTabCount !== undefined && Number.isFinite(Number(rawData.busyTabCount))) {
        session.busyTabCount = Math.max(0, Math.round(Number(rawData.busyTabCount)));
        if (session.hello) session.hello.busyTabCount = session.busyTabCount;
      }
      if (rawData.managedTabCount !== undefined && Number.isFinite(Number(rawData.managedTabCount))) {
        session.managedTabCount = Math.max(0, Math.round(Number(rawData.managedTabCount)));
        if (session.hello) session.hello.managedTabCount = session.managedTabCount;
      }
      if (rawData.maxPoolTabs !== undefined && Number.isInteger(Number(rawData.maxPoolTabs))) {
        session.maxPoolTabs = Math.max(1, Number(rawData.maxPoolTabs));
        if (session.hello) session.hello.maxPoolTabs = session.maxPoolTabs;
      }
      return;
    }

    if (msg.event === 'task.progress') {
      const rawData = (msg.data && typeof msg.data === 'object') ? msg.data : msg;
      let targetCur = null;
      if (msg.id && session.activeTasks.has(msg.id)) {
        targetCur = session.activeTasks.get(msg.id);
      } else if (msg.id) {
        for (const s of state.sessions.values()) {
          if (s.activeTasks.has(msg.id)) {
            targetCur = s.activeTasks.get(msg.id);
            break;
          }
        }
      } else if (session.activeTasks.size === 1) {
        targetCur = session.activeTasks.values().next().value || null;
      }
      const targetTaskId = (targetCur && targetCur.taskId)
        || (typeof rawData.taskId === 'string' && rawData.taskId ? rawData.taskId : null)
        || (typeof msg.taskId === 'string' && msg.taskId ? msg.taskId : null);

      if (targetTaskId) {
        taskStore.updateTaskProgress(targetTaskId, rawData);
      }
      if (targetCur && typeof targetCur.onProgress === 'function') {
        try { targetCur.onProgress(rawData); } catch (_) { /* ignore */ }
      }
      return;
    }

    log('extension event', session.sessionId, msg.id, msg.event);
  }
}

function attachExtension(ws, req) {
  const sessionId = `session-${++state.sessionSeq}`;
  const session = {
    sessionId,
    explicitSessionId: false,
    ws,
    connectedAt: Date.now(),
    remote: req.socket.remoteAddress || '',
    hello: null,
    availableProviders: null, // null means wildcard/legacy (supports any provider)
    tabPool: false,
    maxPoolTabs: settings.maxPoolTabs,
    busyTabCount: 0,
    managedTabCount: 0,
    activeTasks: new Map(), // cmdId -> active command entry
    inFlightJobs: new Map(), // jobId -> reserved/running job slot
    pendingDirectCmds: new Map(), // cmdId -> out-of-band maintenance cmd (e.g. closeOurs)
    providerNextLaunchAt: new Map(), // provider -> earliest next staggered launch timestamp
    exclusiveRunning: false,
    busy: false,
    current: null,
    lastAskStartedAt: 0,
    lastAskFinishedAt: 0,
    pacingReadyAt: 0,
    asksCompleted: 0,
  };

  state.sessions.set(sessionId, session);
  state.wsToSession.set(ws, session);
  log(`extension connected (${sessionId}) from ${session.remote}; active sessions=${state.sessions.size}`);

  const heartbeat = setInterval(() => {
    if (ws.closed) return;
    ws.sendText(JSON.stringify({ type: 'keepalive', t: Date.now() }));
  }, HEARTBEAT_MS);
  if (heartbeat.unref) heartbeat.unref();

  ws.on('message', (text) => {
    let msg;
    try { msg = JSON.parse(text); } catch (_) { return; }
    handleExtMessage(ws, msg);
  });

  ws.on('close', () => {
    clearInterval(heartbeat);
    state.wsToSession.delete(ws);
    if (state.sessions.get(session.sessionId) === session) {
      state.sessions.delete(session.sessionId);
    }
    log(`extension disconnected (${session.sessionId}); active sessions=${state.sessions.size}`);
    failSessionActiveTasks(session, 'EXTENSION_DISCONNECTED', '扩展与本地中继的连接已断开');
    schedulePump(0);
  });

  ws.on('error', () => { /* close handler will follow */ });

  try {
    ws.sendText(JSON.stringify({
      type: 'welcome',
      version: VERSION,
      sessionId,
      heartbeatMs: HEARTBEAT_MS,
      maxConcurrency: settings.maxConcurrency,
      maxPoolTabs: settings.maxPoolTabs,
      pacing: { minIntervalMs: settings.minIntervalMs, jitterMs: settings.jitterMs, dailyLimit: settings.dailyLimit },
    }));
  } catch (_) { /* ignore */ }

  schedulePump(0);
}

// ---------------------------------------------------------------------------
// Session Selection, Multi-Slot Concurrency, Pacing & Auto-Failover
// ---------------------------------------------------------------------------
function sessionAdvertisesProvider(session, provider) {
  if (!session || !session.ws || session.ws.closed) return false;
  if (session.availableProviders === null) return true;
  return Array.isArray(session.availableProviders) && session.availableProviders.includes(provider);
}

function sessionHasSlotForJob(session, exclusive) {
  if (!session || !session.ws || session.ws.closed) return false;
  if (session.exclusiveRunning) return false;
  const maxSlots = getSessionMaxConcurrency(session);
  if (exclusive || !session.tabPool) {
    return session.inFlightJobs.size === 0;
  }
  return session.inFlightJobs.size < maxSlots;
}

function reserveSessionSlot(session, job, provider, exclusive) {
  const now = Date.now();
  session.inFlightJobs.set(job.id, {
    jobId: job.id,
    cmd: job.cmd,
    taskId: (job.meta && job.meta.taskId) || null,
    workerId: getJobWorkerId(job),
    provider,
    exclusive: !!exclusive,
    startedAt: now,
  });
  if (exclusive || !session.tabPool) {
    session.exclusiveRunning = true;
  } else if (job.cmd === 'ask') {
    const staggerMs = computeLaunchStaggerMs();
    session.providerNextLaunchAt.set(provider, staggerMs > 0 ? (now + staggerMs) : 0);
  }
  syncSessionLegacyFields(session);
}

function releaseSessionSlot(session, jobId) {
  if (!session) return;
  session.inFlightJobs.delete(jobId);
  let stillExclusive = false;
  for (const item of session.inFlightJobs.values()) {
    if (item.exclusive || !session.tabPool) {
      stillExclusive = true;
      break;
    }
  }
  session.exclusiveRunning = stillExclusive;
  syncSessionLegacyFields(session);
}

function selectSessionForProvider(provider, {
  isAsk = true,
  exclusive = false,
  excludePairs = null,
  allowUnadvertisedFallback = true,
} = {}) {
  const now = Date.now();
  const allConnected = Array.from(state.sessions.values()).filter((s) => s.ws && !s.ws.closed);
  if (!allConnected.length) {
    return { session: null, reason: 'no_sessions', minWaitMs: 250 };
  }

  const untried = allConnected.filter((s) => !excludePairs || !excludePairs.has(`${s.sessionId}:${provider}`));
  if (!untried.length) {
    return { session: null, reason: 'all_tried', minWaitMs: 0 };
  }

  const matching = untried.filter((s) => sessionAdvertisesProvider(s, provider));
  const pool = matching.length > 0
    ? matching
    : (allowUnadvertisedFallback ? untried : untried.filter((s) => Array.isArray(s.availableProviders) && s.availableProviders.length === 0));

  if (!pool.length) {
    return { session: null, reason: 'no_matching_provider', minWaitMs: 0 };
  }

  const availablePool = pool
    .filter((s) => sessionHasSlotForJob(s, exclusive))
    .sort((a, b) => a.inFlightJobs.size - b.inFlightJobs.size);

  if (!availablePool.length) {
    return { session: null, reason: 'busy', minWaitMs: 100 };
  }

  if (!isAsk) {
    return { session: availablePool[0], reason: 'ready', minWaitMs: 0 };
  }

  let minWaitMs = Infinity;
  for (const s of availablePool) {
    const useLegacyPostFinishPacing = !s.tabPool || exclusive;
    const readyAt = useLegacyPostFinishPacing
      ? (s.pacingReadyAt || 0)
      : (s.providerNextLaunchAt.get(provider) || 0);
    const wait = readyAt - now;
    if (wait <= 0) {
      return { session: s, reason: 'ready', minWaitMs: 0 };
    }
    if (wait < minWaitMs) minWaitMs = wait;
  }

  return { session: null, reason: 'pacing', minWaitMs: Number.isFinite(minWaitMs) ? Math.max(10, minWaitMs) : 100 };
}

function sendCommandOnSession(session, cmd, payload, timeoutMs, {
  taskId = null,
  workerId = null,
  provider = null,
  onProgress = null,
  directMaintenance = false,
} = {}) {
  const cmdId = crypto.randomUUID();
  const isAsk = cmd === 'ask';
  const now = Date.now();
  if (isAsk) {
    session.lastAskStartedAt = now;
    state.lastAskStartedAt = now;
  }

  const targetMap = directMaintenance ? session.pendingDirectCmds : session.activeTasks;

  return new Promise((resolve) => {
    const timeoutBudget = timeoutMs + 10000 + (isAsk ? settings.minIntervalMs + settings.jitterMs : 0);
    const timer = setTimeout(() => {
      const cur = targetMap.get(cmdId);
      if (cur) {
        targetMap.delete(cmdId);
        syncSessionLegacyFields(session);
        cur.resolve({ ok: false, error: { code: 'TIMEOUT', message: '等待扩展返回超时（' + timeoutBudget + 'ms）' } });
      }
    }, timeoutBudget);

    const entry = {
      id: cmdId,
      cmd,
      taskId,
      workerId,
      provider,
      onProgress,
      startedAt: now,
      resolve: (r) => {
        clearTimeout(timer);
        resolve(r);
      },
    };
    targetMap.set(cmdId, entry);
    syncSessionLegacyFields(session);

    try {
      session.ws.sendText(JSON.stringify({ type: 'cmd', id: cmdId, cmd, payload }));
    } catch (e) {
      clearTimeout(timer);
      targetMap.delete(cmdId);
      syncSessionLegacyFields(session);
      resolve({ ok: false, error: { code: 'SEND_FAILED', message: String((e && e.message) || e) } });
    }
  });
}

async function acquireFailoverTarget(job, providerChain, startIdx, triedPairs, exclusive) {
  const waitDeadline = Date.now() + 3000;
  for (;;) {
    let sawBusyCandidate = false;
    let minPacingWait = Infinity;

    for (let i = startIdx; i < providerChain.length; i++) {
      const candidateProvider = providerChain[i];
      const sel = selectSessionForProvider(candidateProvider, {
        isAsk: true,
        exclusive,
        excludePairs: triedPairs,
        allowUnadvertisedFallback: false,
      });
      if (sel.session) {
        reserveSessionSlot(sel.session, job, candidateProvider, exclusive);
        return { provider: candidateProvider, session: sel.session, providerIdx: i };
      }
      if (sel.reason === 'busy') {
        sawBusyCandidate = true;
      } else if (sel.reason === 'pacing') {
        sawBusyCandidate = true;
        minPacingWait = Math.min(minPacingWait, sel.minWaitMs);
      }
    }

    if (!sawBusyCandidate || Date.now() >= waitDeadline) {
      return null;
    }
    const waitMs = Number.isFinite(minPacingWait) ? Math.min(250, Math.max(20, minPacingWait)) : 80;
    await sleep(waitMs);
  }
}

async function runJobOnPool(job, initialSession, initialProvider, exclusive = false) {
  const isAsk = job.cmd === 'ask';
  const taskId = (job.meta && job.meta.taskId) || null;
  const workerId = getJobWorkerId(job);
  const fallbackList = Array.isArray(job.fallbackProviders) ? job.fallbackProviders : [];
  const providerChain = [initialProvider, ...fallbackList.filter((p) => p && p !== initialProvider)];
  const triedPairs = new Set();
  const failoverHistory = [];

  let curSession = initialSession;
  let curProvider = initialProvider;
  let curProviderIdx = 0;
  let startedHookCalled = false;
  let finalResult = null;

  try {
    for (;;) {
      triedPairs.add(`${curSession.sessionId}:${curProvider}`);

      if (!startedHookCalled) {
        startedHookCalled = true;
        if (job.meta && typeof job.meta.onStart === 'function') {
          try { job.meta.onStart(job, curSession, curProvider); } catch (e) { log('job onStart error', e); }
        }
      } else if (taskId) {
        taskStore.markRunning(taskId, { sessionId: curSession.sessionId, provider: curProvider });
      }

      const attemptPayload = {
        ...job.payload,
        provider: curProvider,
      };
      if (isAsk && attemptPayload.maxPoolTabs === undefined) {
        attemptPayload.maxPoolTabs = settings.maxPoolTabs;
      }
      if (failoverHistory.length > 0 && attemptPayload.chatUrl) {
        attemptPayload.chatUrl = null;
        attemptPayload.newChat = true;
      }

      const useLegacyPacing = !curSession.tabPool || exclusive;
      let result;
      try {
        result = await sendCommandOnSession(curSession, job.cmd, attemptPayload, job.timeoutMs, {
          taskId,
          workerId,
          provider: curProvider,
          onProgress: job.meta && job.meta.onProgress,
        });
      } finally {
        if (isAsk) {
          const fin = Date.now();
          curSession.lastAskFinishedAt = fin;
          if (useLegacyPacing) {
            curSession.pacingReadyAt = computeNextPacingReadyAt(fin);
          }
          curSession.asksCompleted += 1;
          state.lastAskFinishedAt = fin;
        }
        if (useLegacyPacing) {
          await sleep(150);
        }
        releaseSessionSlot(curSession, job.id);
        schedulePump(0);
      }

      finalResult = result;
      if (result.ok || !isAsk || job.cancelled) {
        break;
      }

      const errCode = result.error && result.error.code;
      if (!FAILOVER_ERROR_CODES.has(errCode)) {
        break;
      }

      const nextTarget = await acquireFailoverTarget(job, providerChain, curProviderIdx, triedPairs, exclusive);
      if (!nextTarget) {
        break;
      }

      const entry = {
        fromProvider: curProvider,
        fromSessionId: curSession.sessionId,
        toProvider: nextTarget.provider,
        toSessionId: nextTarget.session.sessionId,
        reasonCode: errCode,
        reasonMessage: (result.error && result.error.message) || errCode,
        at: Date.now(),
      };
      failoverHistory.push(entry);
      log(`auto-failover (${taskId || job.id}): ${entry.fromProvider}@${entry.fromSessionId} -> ${entry.toProvider}@${entry.toSessionId} (${errCode})`);

      if (taskId) {
        taskStore.recordTaskFailover(taskId, entry, nextTarget.provider, nextTarget.session.sessionId);
      }

      curSession = nextTarget.session;
      curProvider = nextTarget.provider;
      curProviderIdx = nextTarget.providerIdx;
    }
  } catch (e) {
    if (curSession) {
      releaseSessionSlot(curSession, job.id);
      schedulePump(0);
    }
    finalResult = {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: String((e && e.message) || e) },
    };
  }

  if (isAsk) {
    state.asksCompleted += 1;
    refreshDailyCounter();
    state.dailyAsks += 1;
  }

  if (finalResult && finalResult.ok && failoverHistory.length > 0) {
    finalResult = {
      ...finalResult,
      data: {
        ...(finalResult.data || {}),
        provider: curProvider,
        failoverHistory,
      },
    };
  }

  if (job.meta) {
    job.meta.finalProvider = curProvider;
    job.meta.finalSessionId = curSession ? curSession.sessionId : null;
    job.meta.failoverHistory = failoverHistory;
    if (typeof job.meta.onComplete === 'function') {
      try {
        job.meta.onComplete(finalResult);
      } catch (err) {
        log('job onComplete error', taskId || job.id, err);
      }
    }
  }

  if (workerId && state.activeWorkerJobs.get(workerId) === job.id) {
    state.activeWorkerJobs.delete(workerId);
    schedulePump(0);
  }

  job.resolve(finalResult);
}

function enqueue(cmd, payload, timeoutMs, meta = null, fallbackProviders = []) {
  if (state.queue.length >= MAX_QUEUE) {
    return Promise.resolve({ ok: false, error: { code: 'QUEUE_FULL', message: '中继队列已满，请稍后再试' } });
  }
  const job = {
    id: crypto.randomUUID(),
    cmd,
    payload: payload || {},
    fallbackProviders: Array.isArray(fallbackProviders) ? fallbackProviders : [],
    timeoutMs,
    meta,
    enqueuedAt: Date.now(),
    cancelled: false,
  };
  return new Promise((resolve) => {
    job.resolve = resolve;
    state.queue.push(job);
    pump();
  });
}

function triggerOnDemandWorkerBrowserIfNeeded(desiredProvider) {
  if (state.autoLaunchInFlight) return;
  const now = Date.now();
  if (now - state.lastAutoLaunchAttemptAt < 10000) return;
  const wbStatus = browserManager.getStatus();
  if (wbStatus.running || !settings.workerBrowserAutoLaunch) return;

  state.autoLaunchInFlight = true;
  state.lastAutoLaunchAttemptAt = now;
  log(`auto-launching dedicated worker browser on demand (provider=${desiredProvider})`);
  browserManager.start({
    minimized: settings.workerBrowserMinimized,
    keepAlive: settings.workerBrowserKeepAlive,
    openConsole: false,
    openProviders: [desiredProvider || 'gemini'],
  }).catch((err) => {
    log('on-demand worker-browser start error:', err && err.message);
  }).finally(() => {
    state.autoLaunchInFlight = false;
  });
}

function pump() {
  if (!state.queue.length) return;

  const now = Date.now();
  let minWakeMs = Infinity;

  for (let i = 0; i < state.queue.length; i++) {
    const job = state.queue[i];
    if (job.cancelled) {
      state.queue.splice(i, 1);
      i--;
      continue;
    }

    const isAsk = job.cmd === 'ask';
    if (isAsk && dailyQuotaExceeded()) {
      state.queue.splice(i, 1);
      i--;
      job.resolve({
        ok: false,
        error: {
          code: 'DAILY_LIMIT_EXCEEDED',
          message: `已达到今日调用上限（${state.dailyAsks}/${settings.dailyLimit}），请明日再试或调整 GB_DAILY_LIMIT`,
        },
      });
      continue;
    }

    const desiredProvider = normalizeProvider(job.payload && job.payload.provider, 'gemini') || 'gemini';

    if (state.sessions.size === 0) {
      const wbRunning = browserManager.getStatus().running;
      const autoLaunchActive = settings.workerBrowserAutoLaunch === true || wbRunning;
      if (settings.workerBrowserAutoLaunch === true && !wbRunning) {
        triggerOnDemandWorkerBrowserIfNeeded(desiredProvider);
      }
      const connectWaitBudgetMs = autoLaunchActive ? 12000 : 20000;
      const waited = now - job.enqueuedAt;
      if (waited >= connectWaitBudgetMs) {
        state.queue.splice(i, 1);
        i--;
        job.resolve({
          ok: false,
          error: {
            code: 'EXTENSION_NOT_CONNECTED',
            message: 'Chrome 扩展尚未连接本地中继。请确认浏览器正在运行、Gemini Bridge 扩展已加载并启用。',
          },
        });
        continue;
      }
      minWakeMs = Math.min(minWakeMs, Math.min(250, connectWaitBudgetMs - waited));
      continue;
    }

    // Serialize tasks sharing the exact same workerId while allowing distinct workers to dispatch in parallel
    const workerId = getJobWorkerId(job);
    if (workerId && state.activeWorkerJobs.has(workerId)) {
      continue;
    }

    const exclusive = isSharedTabSyncAsk(job);
    let sel = selectSessionForProvider(desiredProvider, {
      isAsk,
      exclusive,
      excludePairs: null,
      allowUnadvertisedFallback: job.fallbackProviders.length === 0,
    });

    // If primary provider has zero advertising sessions and fallbackProviders ARE configured,
    // allow immediate routing to the first available fallbackProvider if no session advertises desiredProvider
    let chosenProvider = desiredProvider;
    if (!sel.session && sel.reason === 'no_matching_provider' && isAsk && job.fallbackProviders.length > 0) {
      for (const fb of job.fallbackProviders) {
        const fbSel = selectSessionForProvider(fb, { isAsk, exclusive, excludePairs: null, allowUnadvertisedFallback: false });
        if (fbSel.session) {
          sel = fbSel;
          chosenProvider = fb;
          if (job.meta) {
            const preFailover = {
              fromProvider: desiredProvider,
              fromSessionId: null,
              toProvider: fb,
              toSessionId: fbSel.session.sessionId,
              reasonCode: 'NO_PROVIDER_TAB',
              reasonMessage: `No connected browser session has an active ${desiredProvider} tab`,
              at: Date.now(),
            };
            if (job.meta.taskId) {
              taskStore.recordTaskFailover(job.meta.taskId, preFailover, fb, fbSel.session.sessionId);
            }
          }
          break;
        }
        if (fbSel.reason === 'busy' || fbSel.reason === 'pacing') {
          sel = fbSel;
          break;
        }
      }
      // If still no session advertises any provider in the chain (e.g. browser has 0 provider tabs open yet), fall back to any available session
      if (!sel.session && sel.reason === 'no_matching_provider') {
        sel = selectSessionForProvider(desiredProvider, { isAsk, exclusive, excludePairs: null, allowUnadvertisedFallback: true });
      }
    }

    if (sel.session) {
      state.queue.splice(i, 1);
      i--;
      if (workerId) {
        state.activeWorkerJobs.set(workerId, job.id);
      }
      reserveSessionSlot(sel.session, job, chosenProvider, exclusive);
      runJobOnPool(job, sel.session, chosenProvider, exclusive);
      continue;
    }

    if (sel.minWaitMs > 0) {
      minWakeMs = Math.min(minWakeMs, sel.minWaitMs);
    }
  }

  if (state.queue.length > 0 && Number.isFinite(minWakeMs)) {
    schedulePump(Math.max(15, minWakeMs));
  }
}

async function submitAsyncTask(body, { forcedWorker = null, forceFollowup = false } = {}) {
  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt.trim()) {
    return { status: 400, body: { ok: false, error: { code: 'EMPTY_PROMPT', message: 'prompt 为空' } } };
  }
  if (prompt.length > 200000) {
    return { status: 413, body: { ok: false, error: { code: 'PROMPT_TOO_LONG', message: 'prompt 超过 200000 字符' } } };
  }
  if (dailyQuotaExceeded()) {
    return {
      status: 429,
      body: {
        ok: false,
        error: {
          code: 'DAILY_LIMIT_EXCEEDED',
          message: `已达到今日调用上限（${state.dailyAsks}/${settings.dailyLimit}），请明日再试或调整 GB_DAILY_LIMIT`,
        },
      },
    };
  }
  if (state.queue.length >= MAX_QUEUE) {
    return { status: 429, body: { ok: false, error: { code: 'QUEUE_FULL', message: '中继队列已满，请稍后再试' } } };
  }

  let requestedWorkerId = forcedWorker
    ? forcedWorker.workerId
    : (typeof body.workerId === 'string' && body.workerId.trim() ? body.workerId.trim() : undefined);
  const existingWorker = forcedWorker || (requestedWorkerId ? taskStore.getWorker(requestedWorkerId) : null);

  const defaultProvider = (existingWorker && existingWorker.provider) || 'gemini';
  const provider = normalizeProvider(body.provider, defaultProvider);
  if (!provider) {
    return {
      status: 400,
      body: {
        ok: false,
        error: {
          code: 'INVALID_PROVIDER',
          message: `provider 必须是 ${SUPPORTED_PROVIDERS.join(' / ')}`,
        },
      },
    };
  }

  const fbCheck = normalizeFallbackProviders(body.fallbackProviders, provider);
  if (!fbCheck.ok) {
    return { status: 400, body: { ok: false, error: fbCheck.error } };
  }

  let requestedMode;
  if (body.mode !== undefined && body.mode !== null && body.mode !== '') {
    requestedMode = normalizeMode(body.mode, null);
    if (!requestedMode) {
      return {
        status: 400,
        body: {
          ok: false,
          error: {
            code: 'INVALID_MODE',
            message: `mode 必须是 ${SUPPORTED_MODES.join(' / ')}`,
          },
        },
      };
    }
  }

  const attCheck = validateAttachments(body.attachments);
  if (!attCheck.ok) {
    return { status: attCheck.status, body: { ok: false, error: attCheck.error } };
  }

  if (body.connector !== undefined && body.connector !== null) {
    if (typeof body.connector !== 'string' || body.connector.trim().length > 200 || /[\r\n\0]/.test(body.connector)) {
      return {
        status: 400,
        body: { ok: false, error: { code: 'INVALID_CONNECTOR', message: 'connector 必须是合法的字符串（如 @webcodex / builtin / none）' } },
      };
    }
  }

  if (body.projectDir !== undefined && body.projectDir !== null) {
    if (typeof body.projectDir !== 'string' || body.projectDir.trim().length > 2000 || /[\r\n\0]/.test(body.projectDir)) {
      return {
        status: 400,
        body: { ok: false, error: { code: 'INVALID_PROJECT_DIR', message: 'projectDir 必须是合法的本地目录路径字符串' } },
      };
    }
  }

  if (body.codingTask !== undefined && body.codingTask !== null && typeof body.codingTask !== 'boolean') {
    return {
      status: 400,
      body: { ok: false, error: { code: 'INVALID_CODING_TASK', message: 'codingTask 必须是布尔值' } },
    };
  }

  if (body.readOnly !== undefined && body.readOnly !== null && typeof body.readOnly !== 'boolean') {
    return {
      status: 400,
      body: { ok: false, error: { code: 'INVALID_READ_ONLY', message: 'readOnly 必须是布尔值' } },
    };
  }

  const effectiveReadOnly = typeof body.readOnly === 'boolean'
    ? body.readOnly
    : Boolean(existingWorker && existingWorker.readOnly);
  if (effectiveReadOnly && body.createWorktree === true) {
    return {
      status: 400,
      body: { ok: false, error: { code: 'READ_ONLY_CONFLICT', message: 'readOnly: true 不能与 createWorktree: true 同时使用（创建 git worktree 会写入 .git 和磁盘）' } },
    };
  }

  // Relay-native managed git worktree creation when createWorktree: true and worktree is not pre-supplied
  let resolvedWorktreeInput = forceFollowup ? undefined : body.worktree;
  let resolvedBranchInput = forceFollowup ? undefined : body.branch;
  let managedWorktreeId;
  if (!forceFollowup && body.createWorktree === true && (!resolvedWorktreeInput || !String(resolvedWorktreeInput).trim())) {
    const wtRes = await createManagedWorktree({
      repo: body.repo,
      workerId: requestedWorkerId,
      branch: resolvedBranchInput,
      worktree: undefined,
      stateDir: STATE_DIR,
      taskStore,
    });
    if (!wtRes.ok) {
      return { status: wtRes.status || 400, body: { ok: false, error: wtRes.error } };
    }
    resolvedWorktreeInput = wtRes.data.path;
    resolvedBranchInput = wtRes.data.branch;
    managedWorktreeId = wtRes.data.id;
    if (!requestedWorkerId && wtRes.data.workerId) {
      requestedWorkerId = wtRes.data.workerId;
    }
  }

  let explicitNewChat = false;
  let newChat;
  let chatUrl = null;
  if (forceFollowup) {
    newChat = false;
    chatUrl = existingWorker && existingWorker.geminiUrl ? existingWorker.geminiUrl : null;
  } else if (existingWorker && existingWorker.geminiUrl) {
    if (body.newChat === true) {
      explicitNewChat = true;
      newChat = true;
      chatUrl = null;
    } else {
      newChat = false;
      chatUrl = existingWorker.geminiUrl;
    }
  } else {
    explicitNewChat = body.newChat === true;
    newChat = body.newChat !== false;
    chatUrl = null;
  }

  const explicitPromptPrefix = (body.promptPrefix !== undefined && body.promptPrefix !== null)
    ? String(body.promptPrefix)
    : undefined;

  const requestedModel = typeof body.model === 'string' && body.model.trim()
    ? body.model.trim().slice(0, 100)
    : undefined;
  const requestedThinkingLevel = typeof body.thinkingLevel === 'string' && body.thinkingLevel.trim()
    ? body.thinkingLevel.trim().slice(0, 50)
    : undefined;

  const { task } = taskStore.createTask({
    prompt,
    workerId: requestedWorkerId,
    provider,
    fallbackProviders: fbCheck.list,
    model: requestedModel,
    thinkingLevel: requestedThinkingLevel,
    mode: requestedMode,
    worktree: resolvedWorktreeInput,
    projectDir: body.projectDir,
    repo: body.repo,
    createWorktree: body.createWorktree === true,
    connector: body.connector,
    codingTask: typeof body.codingTask === 'boolean' ? body.codingTask : undefined,
    readOnly: typeof body.readOnly === 'boolean' ? body.readOnly : undefined,
    branch: resolvedBranchInput,
    managedWorktreeId,
    doneMarker: body.doneMarker,
    resultFile: body.resultFile,
    promptPrefix: explicitPromptPrefix,
    attachments: attCheck.items,
    requireResultFile: body.requireResultFile === true,
    relaySettings: settings,
  });

  const timeoutMs = clamp(Number(body.timeoutMs) || DEFAULT_TASK_TIMEOUT_MS, 5000, 1200000);
  const payload = {
    prompt: task.wrappedPrompt,
    provider,
    workerId: task.workerId,
    isolateTab: true,
    maxPoolTabs: settings.maxPoolTabs,
    model: task.model || undefined,
    thinkingLevel: task.thinkingLevel || undefined,
    mode: task.mode || undefined,
    timeoutMs,
    newChat,
    chatUrl,
    stableMs: body.stableMs != null ? Number(body.stableMs) : undefined,
    doneMarker: task.doneMarker,
    toolGapMs: body.toolGapMs != null ? Number(body.toolGapMs) : undefined,
    autoAllow: body.autoAllow !== false,
    readOnly: Boolean(task.readOnly),
  };

  let taskCompletedOnce = false;
  const finalizeAsyncTask = (result) => {
    if (taskCompletedOnce) return;
    taskCompletedOnce = true;
    const currentTask = taskStore.getTask(task.taskId);
    if (currentTask && currentTask.status === 'cancelled') return;
    const latestHistory = Array.isArray(currentTask && currentTask.failoverHistory) && currentTask.failoverHistory.length > 0
      ? currentTask.failoverHistory
      : jobMeta.failoverHistory;
    taskStore.completeTask(task.taskId, result, {
      provider: jobMeta.finalProvider,
      sessionId: jobMeta.finalSessionId,
      failoverHistory: latestHistory,
    });
  };

  const jobMeta = {
    taskId: task.taskId,
    workerId: task.workerId,
    explicitNewChat,
    attachmentMeta: attCheck.items,
    onStart: (job, session, activeProvider) => {
      job.payload.maxPoolTabs = settings.maxPoolTabs;
      if (!job.meta.explicitNewChat && !job.payload.chatUrl) {
        const w = taskStore.getWorker(job.meta.workerId);
        if (w && w.geminiUrl && (!w.provider || w.provider === activeProvider)) {
          job.payload.chatUrl = w.geminiUrl;
          job.payload.newChat = false;
        }
      }
      if (job.meta.attachmentMeta && job.meta.attachmentMeta.length && !job.payload.attachments) {
        job.payload.attachments = encodeAttachmentsForExt(job.meta.attachmentMeta);
      }
      taskStore.markRunning(job.meta.taskId, {
        sessionId: session ? session.sessionId : null,
        provider: activeProvider,
      });
    },
    onComplete: (result) => {
      finalizeAsyncTask(result);
    },
  };

  enqueue('ask', payload, timeoutMs, jobMeta, fbCheck.list).then((result) => {
    finalizeAsyncTask(result);
  }).catch((err) => {
    log('async task handler error', task.taskId, err);
    if (!taskCompletedOnce) {
      taskCompletedOnce = true;
      const currentTask = taskStore.getTask(task.taskId);
      if (currentTask && currentTask.status !== 'cancelled') {
        taskStore.completeTask(task.taskId, {
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: String((err && err.message) || err) },
        });
      }
    }
  });

  return {
    status: 202,
    body: {
      ok: true,
      data: {
        taskId: task.taskId,
        workerId: task.workerId,
        provider: task.provider,
        fallbackProviders: task.fallbackProviders,
        model: task.model,
        thinkingLevel: task.thinkingLevel,
        mode: task.mode,
        status: 'queued',
        resultFile: task.resultFile,
        doneMarker: task.doneMarker,
        worktree: task.worktree,
        projectDir: task.projectDir,
        connector: task.connector,
        connectorMode: task.connectorMode,
        codingTask: task.codingTask,
        readOnly: Boolean(task.readOnly),
        worktreeId: task.managedWorktreeId,
        branch: task.branch,
        attachments: task.attachments,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Security Helpers & HTTP API
// ---------------------------------------------------------------------------
function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function isExtensionOrigin(originStr) {
  if (typeof originStr !== 'string') return false;
  return /^(chrome-extension|moz-extension):\/\/[^\s/]+$/i.test(originStr.trim());
}

function isAllowedLoopbackOrExtOrigin(originStr, port = PORT) {
  if (typeof originStr !== 'string') return false;
  const trimmed = originStr.trim();
  if (!trimmed) return false;
  if (isExtensionOrigin(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  return (
    lower === `http://127.0.0.1:${port}` ||
    lower === `http://localhost:${port}` ||
    lower === `http://[::1]:${port}`
  );
}

function isJsonContentTypeHeader(ctHeader) {
  if (typeof ctHeader !== 'string') return false;
  return ctHeader.trim().toLowerCase().startsWith('application/json');
}

function checkMutatingContentTypeGuard(req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'POST' && method !== 'PUT' && method !== 'DELETE') {
    return { ok: true };
  }
  const rawCt = req.headers['content-type'];
  const ct = Array.isArray(rawCt) ? rawCt[0] : rawCt;
  if (ct !== undefined && String(ct).trim() !== '') {
    if (!isJsonContentTypeHeader(String(ct))) {
      return {
        ok: false,
        status: 415,
        error: { code: 'INVALID_CONTENT_TYPE', message: 'Content-Type must be application/json' },
      };
    }
    return { ok: true };
  }
  // No Content-Type header: allow non-browser CLI/Node calls (note: Node undici fetch sets sec-fetch-mode: cors without origin/sec-fetch-site),
  // while rejecting all browser requests (which carry Origin, Sec-Fetch-Site, or non-cors Sec-Fetch-Mode like no-cors/navigate).
  const sfm = String(req.headers['sec-fetch-mode'] || '').trim().toLowerCase();
  if (
    req.headers.origin !== undefined ||
    req.headers['sec-fetch-site'] !== undefined ||
    (sfm !== '' && sfm !== 'cors')
  ) {
    return {
      ok: false,
      status: 415,
      error: { code: 'INVALID_CONTENT_TYPE', message: 'Content-Type must be application/json' },
    };
  }
  return { ok: true };
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const rawCt = req.headers['content-type'];
    const ct = Array.isArray(rawCt) ? rawCt[0] : rawCt;
    if (ct !== undefined && String(ct).trim() !== '' && !isJsonContentTypeHeader(String(ct))) {
      reject(Object.assign(new Error('Content-Type must be application/json'), { statusCode: 415, code: 'INVALID_CONTENT_TYPE' }));
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { reject(new Error('JSON 格式无效')); }
    });
    req.on('error', reject);
  });
}

function hostAllowed(req) {
  const h = String(req.headers.host || '').toLowerCase();
  return h.startsWith('127.0.0.1') || h.startsWith('localhost') || h.startsWith('[::1]');
}

function tokenAllowed(req) {
  if (!TOKEN) return true;
  const xBridge = req.headers['x-bridge-token'];
  if (typeof xBridge === 'string' && safeTokenEqual(xBridge.trim(), TOKEN)) return true;
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && safeTokenEqual(xApiKey.trim(), TOKEN)) return true;
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = auth.match(/^\s*Bearer\s+(.+?)\s*$/i);
    if (m && safeTokenEqual(m[1], TOKEN)) return true;
  }
  return false;
}

const gatewayHandler = createGatewayHandler({
  taskStore,
  submitGatewayTask: (taskBody) => submitAsyncTask(taskBody),
  readJson,
  sendJson,
  defaultTimeoutMs: DEFAULT_TASK_TIMEOUT_MS,
});

const server = http.createServer(async (req, res) => {
  try {
    if (!hostAllowed(req)) {
      sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_HOST', message: '仅接受本机回环地址访问' } });
      return;
    }

    // 1. P0 Loopback Origin & Sec-Fetch-Site CSRF Guard
    const rawOrigin = req.headers.origin;
    const originStr = rawOrigin !== undefined
      ? (Array.isArray(rawOrigin) ? rawOrigin[0] : String(rawOrigin)).trim()
      : undefined;
    if (originStr !== undefined && !isAllowedLoopbackOrExtOrigin(originStr, PORT)) {
      sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-origin request blocked' } });
      return;
    }
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (secFetchSite === 'cross-site' && !isExtensionOrigin(originStr || '')) {
      sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-origin request blocked' } });
      return;
    }

    if (req.method === 'OPTIONS') {
      const headers = {
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Bridge-Token, X-Api-Key, X-Worker-Id',
      };
      if (originStr && isAllowedLoopbackOrExtOrigin(originStr, PORT)) {
        headers['Access-Control-Allow-Origin'] = originStr;
        headers.Vary = 'Origin';
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    // 2. P0 Strict Content-Type Guard on all mutating HTTP methods
    const ctCheck = checkMutatingContentTypeGuard(req);
    if (!ctCheck.ok) {
      sendJson(res, ctCheck.status, { ok: false, error: ctCheck.error });
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/') {
      let html;
      try {
        html = fs.readFileSync(UI_HTML_PATH, 'utf8');
      } catch (_) {
        html = '<!doctype html><html><head><meta charset="utf-8"><title>Gemini Bridge v' + VERSION + '</title></head><body><h1>Gemini Bridge relay v' + VERSION + '</h1><p>ui.html missing.</p></body></html>';
      }
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': buf.length,
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
      });
      res.end(buf);
      return;
    }

    if (!tokenAllowed(req)) {
      sendJson(res, 401, {
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          type: 'authentication_error',
          message: '缺少或错误的访问令牌（GB_TOKEN）',
        },
      });
      return;
    }

    // 3. Local OpenAI & Anthropic Compatible /v1 Gateway
    if (await gatewayHandler(req, res, pathname)) {
      return;
    }

    if (req.method === 'GET' && pathname === '/status') {
      refreshDailyCounter();
      const sessionsList = Array.from(state.sessions.values());
      const connected = sessionsList.length > 0;
      const primary = sessionsList[0] || null;
      const runningSession = sessionsList.find((s) => s.current || s.activeTasks.size > 0) || null;
      const activeTaskIds = [];
      let inFlightCount = 0;
      let totalBusyTabCount = 0;
      let totalManagedTabCount = 0;

      const extensionSessions = sessionsList.map((s) => {
        const activeItems = Array.from(s.activeTasks.values()).map((a) => ({
          id: a.id,
          cmd: a.cmd,
          taskId: a.taskId,
          workerId: a.workerId || null,
          provider: a.provider || null,
          startedAt: a.startedAt,
        }));
        for (const item of activeItems) {
          if (item.taskId && !activeTaskIds.includes(item.taskId)) {
            activeTaskIds.push(item.taskId);
          }
        }
        const activeCount = Math.max(s.activeTasks.size, s.inFlightJobs.size);
        inFlightCount += activeCount;
        const sessMaxConcurrency = getSessionMaxConcurrency(s);
        const effBusyTabs = Math.max(s.busyTabCount || 0, s.activeTasks.size);
        const effManagedTabs = s.managedTabCount || 0;
        totalBusyTabCount += effBusyTabs;
        totalManagedTabCount += effManagedTabs;
        const firstCur = s.current || activeItems[0] || null;

        return {
          sessionId: s.sessionId,
          connectedAt: s.connectedAt,
          remote: s.remote,
          hello: s.hello,
          version: (s.hello && s.hello.version) || null,
          availableProviders: s.availableProviders,
          tabPool: !!s.tabPool,
          maxConcurrency: sessMaxConcurrency,
          maxPoolTabs: s.maxPoolTabs || settings.maxPoolTabs,
          activeCount,
          busyTabCount: effBusyTabs,
          managedTabCount: effManagedTabs,
          activeTasks: activeItems,
          busy: !!s.busy,
          atCapacity: !sessionHasSlotForJob(s, false),
          current: firstCur
            ? { id: firstCur.id, cmd: firstCur.cmd, taskId: firstCur.taskId, startedAt: firstCur.startedAt }
            : null,
          lastAskStartedAt: s.lastAskStartedAt || null,
          lastAskFinishedAt: s.lastAskFinishedAt || null,
          asksCompleted: s.asksCompleted || 0,
        };
      });

      const primaryCurrent = runningSession && runningSession.current ? runningSession.current : null;

      sendJson(res, 200, {
        ok: true,
        data: {
          version: VERSION,
          port: PORT,
          extensionConnected: connected,
          extension: primary
            ? {
              sessionId: primary.sessionId,
              connectedAt: primary.connectedAt,
              hello: primary.hello,
              availableProviders: primary.availableProviders,
              tabPool: !!primary.tabPool,
              activeCount: Math.max(primary.activeTasks.size, primary.inFlightJobs.size),
              maxConcurrency: getSessionMaxConcurrency(primary),
              busyTabCount: Math.max(primary.busyTabCount || 0, primary.activeTasks.size),
              managedTabCount: primary.managedTabCount || 0,
              busy: !!primary.busy,
            }
            : null,
          extensionSessions,
          current: primaryCurrent
            ? {
              id: primaryCurrent.id,
              cmd: primaryCurrent.cmd,
              startedAt: primaryCurrent.startedAt,
              sessionId: runningSession.sessionId,
            }
            : null,
          queueLength: state.queue.length,
          inFlightCount,
          maxConcurrency: settings.maxConcurrency,
          maxPoolTabs: settings.maxPoolTabs,
          busyTabCount: totalBusyTabCount,
          managedTabCount: totalManagedTabCount,
          activeTaskId: (primaryCurrent && primaryCurrent.taskId) || activeTaskIds[0] || null,
          activeTaskIds,
          queuedTaskCount: state.queue.filter((j) => j.meta && j.meta.taskId).length,
          workerCount: taskStore.workerCount(),
          worktreeCount: taskStore.listWorktrees().length,
          lastAskStartedAt: state.lastAskStartedAt || null,
          lastAskFinishedAt: state.lastAskFinishedAt || null,
          asksCompleted: state.asksCompleted,
          dailyDate: state.dailyDate,
          dailyAsks: state.dailyAsks,
          dailyLimit: settings.dailyLimit,
          dailyRemaining: settings.dailyLimit > 0 ? Math.max(0, settings.dailyLimit - state.dailyAsks) : null,
          minIntervalMs: settings.minIntervalMs,
          jitterMs: settings.jitterMs,
          defaultPromptPrefix: settings.defaultPromptPrefix || null,
          workspaceMcpMode: settings.workspaceMcpMode,
          externalConnector: settings.externalConnector || '',
          externalConnectorUrl: settings.externalConnectorUrl || '',
          prefixScope: settings.prefixScope,
          workerBrowserPreferred: settings.workerBrowserPreferred,
          workerBrowserMinimized: !!settings.workerBrowserMinimized,
          workerBrowserKeepAlive: !!settings.workerBrowserKeepAlive,
          workerBrowserAutoLaunch: !!settings.workerBrowserAutoLaunch,
          workerBrowserProfileDir: settings.workerBrowserProfileDir || '',
          workerBrowser: browserManager.getStatus(),
          workspaceDir: settings.workspaceDir || process.cwd(),
          remoteMcpPort: settings.remoteMcpPort,
          remoteMcpRunning: isRemoteMcpRunning(),
          remoteMcpReadOnly: !!settings.remoteMcpReadOnly,
          supportedProviders: SUPPORTED_PROVIDERS,
          supportedModes: SUPPORTED_MODES,
          gatewayBaseUrl: `http://127.0.0.1:${PORT}/v1`,
          tokenRequired: !!TOKEN,
        },
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/config') {
      sendJson(res, 200, { ok: true, data: publicSettings() });
      return;
    }

    if (req.method === 'GET' && pathname === '/connectors/detect') {
      const data = await detectLocalMcpConnectors();
      sendJson(res, 200, { ok: true, data });
      return;
    }

    if (req.method === 'POST' && pathname === '/config') {
      let body;
      try { body = await readJson(req); } catch (e) {
        const status = e && e.statusCode ? e.statusCode : 400;
        sendJson(res, status, { ok: false, error: { code: (e && e.code) || 'BAD_REQUEST', message: String(e.message || e) } });
        return;
      }
      const result = applyConfigPatch(body);
      if (!result.ok) { sendJson(res, 400, result); return; }
      sendJson(res, 200, result);
      return;
    }

    // -----------------------------------------------------------------------
    // Dedicated Managed Worker Browser & Background Tab Pool Lifecycle API
    // -----------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/worker-browser/status') {
      sendJson(res, 200, { ok: true, data: browserManager.getStatus() });
      return;
    }

    if (req.method === 'POST' && pathname === '/worker-browser/start') {
      let body = {};
      try { body = await readJson(req); } catch (e) {
        const status = e && e.statusCode ? e.statusCode : 400;
        sendJson(res, status, { ok: false, error: { code: (e && e.code) || 'BAD_REQUEST', message: String((e && e.message) || e) } });
        return;
      }
      const opts = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
      const dryRun = opts.dryRun === true;
      if (!dryRun) {
        let changed = false;
        const rawPref = opts.preferred !== undefined ? opts.preferred : opts.browser;
        if (typeof rawPref === 'string' && SUPPORTED_BROWSER_PREFERENCES.includes(rawPref.trim().toLowerCase())) {
          settings.workerBrowserPreferred = rawPref.trim().toLowerCase();
          changed = true;
        }
        if (typeof opts.keepAlive === 'boolean') {
          settings.workerBrowserKeepAlive = opts.keepAlive;
          changed = true;
        }
        if (typeof opts.profileDir === 'string' && opts.profileDir.trim() && opts.profileDir.trim().length <= 2000) {
          settings.workerBrowserProfileDir = path.resolve(opts.profileDir.trim());
          changed = true;
        }
        if (changed) {
          taskStore.updateSettings(settings);
        }
      }
      const startRes = await browserManager.start({
        preferred: opts.preferred || opts.browser || settings.workerBrowserPreferred,
        binary: typeof opts.binary === 'string' ? opts.binary : '',
        profileDir: typeof opts.profileDir === 'string' && opts.profileDir.trim()
          ? opts.profileDir.trim()
          : settings.workerBrowserProfileDir,
        minimized: typeof opts.minimized === 'boolean' ? opts.minimized : settings.workerBrowserMinimized,
        keepAlive: typeof opts.keepAlive === 'boolean' ? opts.keepAlive : settings.workerBrowserKeepAlive,
        openProviders: opts.openProviders,
        openConsole: opts.openConsole,
        dryRun,
      });
      if (!startRes.ok) {
        sendJson(res, startRes.status || 500, { ok: false, error: startRes.error, data: startRes.data || browserManager.getStatus() });
        return;
      }
      sendJson(res, 200, { ok: true, ...startRes, data: startRes });
      return;
    }

    if (req.method === 'POST' && pathname === '/worker-browser/stop') {
      let body = {};
      try { body = await readJson(req); } catch (_) { /* body optional */ }
      const disableKeepAlive = !(body && body.disableKeepAlive === false);
      if (disableKeepAlive && settings.workerBrowserKeepAlive) {
        settings.workerBrowserKeepAlive = false;
        taskStore.updateSettings(settings);
      }
      const stopRes = await browserManager.stop({ disableKeepAlive });
      sendJson(res, 200, { ok: true, ...stopRes, data: stopRes });
      return;
    }

    if (req.method === 'POST' && pathname === '/extension/close-idle-tabs') {
      let body = {};
      try { body = await readJson(req); } catch (_) { /* body optional */ }
      const force = Boolean(body && body.force === true);
      const connectedSessions = Array.from(state.sessions.values()).filter((s) => s.ws && !s.ws.closed);
      if (!connectedSessions.length) {
        sendJson(res, 200, {
          ok: true,
          data: { closedCount: 0, connectedSessions: 0, sessions: [] },
        });
        return;
      }
      const perSession = await Promise.all(
        connectedSessions.map(async (s) => {
          const r = await sendCommandOnSession(s, 'closeOurs', { force }, 10000, { directMaintenance: true });
          const closed = r && r.ok && r.data
            ? (Number(r.data.closedCount ?? r.data.closed ?? (Array.isArray(r.data.closedTabs) ? r.data.closedTabs.length : 0)) || 0)
            : 0;
          return {
            sessionId: s.sessionId,
            ok: !!(r && r.ok),
            closedCount: closed,
            data: r && r.data ? r.data : null,
            error: r && !r.ok ? r.error : null,
          };
        })
      );
      const totalClosed = perSession.reduce((acc, x) => acc + (x.closedCount || 0), 0);
      sendJson(res, 200, {
        ok: true,
        data: {
          closedCount: totalClosed,
          connectedSessions: connectedSessions.length,
          sessions: perSession,
        },
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/remote-mcp/status') {
      sendJson(res, 200, { ok: true, data: getRemoteMcpStatus() });
      return;
    }

    if (req.method === 'POST' && pathname === '/remote-mcp/start') {
      let body = {};
      try { body = await readJson(req); } catch (_) { /* body optional */ }
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        let changed = false;
        const rawPort = body.remoteMcpPort !== undefined ? body.remoteMcpPort : body.port;
        if (rawPort !== undefined) {
          const p = Number(rawPort);
          if (Number.isInteger(p) && p >= 1 && p <= 65535) {
            settings.remoteMcpPort = p;
            changed = true;
          }
        }
        const rawWs = body.workspaceDir !== undefined ? body.workspaceDir : body.workspace;
        if (typeof rawWs === 'string' && rawWs.trim()) {
          settings.workspaceDir = path.resolve(rawWs.trim());
          changed = true;
        }
        const rawRo = body.remoteMcpReadOnly !== undefined ? body.remoteMcpReadOnly : body.readOnly;
        if (typeof rawRo === 'boolean') {
          settings.remoteMcpReadOnly = rawRo;
          changed = true;
        }
        if (changed) {
          taskStore.updateSettings(settings);
        }
      }
      const resp = await startRemoteMcp();
      sendJson(res, resp.status, resp.body);
      return;
    }

    if (req.method === 'POST' && pathname === '/remote-mcp/stop') {
      try { await readJson(req); } catch (_) { /* body optional */ }
      await tunnelManager.stop();
      await stopRemoteMcp();
      sendJson(res, 200, { ok: true, data: getRemoteMcpStatus() });
      return;
    }

    if (req.method === 'POST' && pathname === '/remote-mcp/tunnel/start') {
      let body = {};
      try { body = await readJson(req); } catch (_) { /* body optional */ }
      const mcpResp = await startRemoteMcp();
      if (!mcpResp.body || !mcpResp.body.ok) {
        sendJson(res, mcpResp.status || 500, mcpResp.body);
        return;
      }
      const mcpStatus = getRemoteMcpStatus();
      const tResp = await tunnelManager.start({
        targetPort: mcpStatus.port,
        mcpToken: mcpStatus.token,
        tunnelToken: settings.tunnelToken,
        tunnelPublicUrl: settings.tunnelPublicUrl,
        mode: typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : 'auto',
        autoDownload: body.autoDownload !== false,
      });
      if (!tResp.ok) {
        sendJson(res, tResp.status || 500, { ok: false, error: tResp.error, data: getRemoteMcpStatus() });
        return;
      }
      sendJson(res, 200, { ok: true, data: getRemoteMcpStatus() });
      return;
    }

    if (req.method === 'POST' && pathname === '/remote-mcp/tunnel/stop') {
      try { await readJson(req); } catch (_) { /* body optional */ }
      await tunnelManager.stop();
      sendJson(res, 200, { ok: true, data: getRemoteMcpStatus() });
      return;
    }

    if (req.method === 'GET' && pathname === '/remote-mcp/audit') {
      const limitParam = url.searchParams.get('limit');
      const parsedLimit = limitParam != null && limitParam !== '' ? Number(limitParam) : 50;
      const limit = clamp(Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.floor(parsedLimit) : 50, 1, 200);
      sendJson(res, 200, { ok: true, data: { entries: readAuditLog(limit) } });
      return;
    }

    if (req.method === 'POST' && pathname === '/remote-mcp/audit/clear') {
      try { await readJson(req); } catch (_) { /* body optional */ }
      clearAuditLog();
      sendJson(res, 200, { ok: true, data: { cleared: true } });
      return;
    }

    if (req.method === 'GET' && pathname === '/projects') {
      const inventory = await buildProjectInventory();
      sendJson(res, 200, { ok: true, data: inventory });
      return;
    }

    if (req.method === 'POST' && pathname === '/projects') {
      let body;
      try { body = await readJson(req); } catch (e) { sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: String((e && e.message) || e) } }); return; }
      const checked = validateProjectEntry(body);
      if (!checked.ok) {
        sendJson(res, 400, { ok: false, error: checked.error });
        return;
      }
      const idx = settings.workspaceProjects.findIndex((p) => p.name === checked.project.name);
      if (idx === -1 && settings.workspaceProjects.length >= MAX_PROJECTS) {
        sendJson(res, 400, { ok: false, error: { code: 'TOO_MANY_PROJECTS', message: `最多只能注册 ${MAX_PROJECTS} 个项目` } });
        return;
      }
      if (idx >= 0) {
        settings.workspaceProjects[idx] = checked.project;
      } else {
        settings.workspaceProjects.push(checked.project);
      }
      taskStore.updateSettings(settings);
      const inventory = await buildProjectInventory();
      const project = inventory.projects.find((p) => p.name === checked.project.name) || checked.project;
      sendJson(res, 200, { ok: true, data: { project, projects: inventory.projects } });
      return;
    }

    const activateProjectMatch = req.method === 'POST' ? pathname.match(/^\/projects\/([^/]+)\/activate$/) : null;
    if (activateProjectMatch) {
      try { await readJson(req); } catch (_) { /* body optional */ }
      const name = decodeURIComponent(activateProjectMatch[1]);
      const found = settings.workspaceProjects.find((p) => p.name === name);
      if (!found) {
        sendJson(res, 404, { ok: false, error: { code: 'PROJECT_NOT_FOUND', message: '项目不存在: ' + name } });
        return;
      }
      settings.workspaceDir = found.path;
      taskStore.updateSettings(settings);
      const project = await enrichProject(found, settings.workspaceDir);
      sendJson(res, 200, { ok: true, data: { activeWorkspace: settings.workspaceDir, project } });
      return;
    }

    const deleteProjectMatch = req.method === 'DELETE' ? pathname.match(/^\/projects\/([^/]+)$/) : null;
    if (deleteProjectMatch) {
      try { await readJson(req); } catch (_) { /* body optional */ }
      const name = decodeURIComponent(deleteProjectMatch[1]);
      const idx = settings.workspaceProjects.findIndex((p) => p.name === name);
      if (idx === -1) {
        sendJson(res, 404, { ok: false, error: { code: 'PROJECT_NOT_FOUND', message: '项目不存在: ' + name } });
        return;
      }
      const [removed] = settings.workspaceProjects.splice(idx, 1);
      taskStore.updateSettings(settings);
      const inventory = await buildProjectInventory();
      sendJson(res, 200, { ok: true, data: { removed, projects: inventory.projects } });
      return;
    }

    // -----------------------------------------------------------------------
    // Managed Git Worktree Lifecycle API
    // -----------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/worktrees') {
      const wtList = await listManagedWorktrees({ taskStore });
      sendJson(res, wtList.status, { ok: true, data: wtList.data });
      return;
    }

    const wtDiffMatch = req.method === 'GET' ? pathname.match(/^\/worktrees\/([^/]+)\/diff$/) : null;
    if (wtDiffMatch) {
      const id = decodeURIComponent(wtDiffMatch[1]);
      const diffRes = await getManagedWorktreeDiff({ id, taskStore });
      sendJson(res, diffRes.status, diffRes.ok ? { ok: true, data: diffRes.data } : { ok: false, error: diffRes.error });
      return;
    }

    const wtMergeMatch = req.method === 'POST' ? pathname.match(/^\/worktrees\/([^/]+)\/merge$/) : null;
    if (wtMergeMatch) {
      let body = {};
      try { body = await readJson(req); } catch (_) { /* body optional */ }
      const id = decodeURIComponent(wtMergeMatch[1]);
      const mergeRes = await mergeManagedWorktree({ id, options: body || {}, taskStore });
      sendJson(res, mergeRes.status, mergeRes.ok ? { ok: true, data: mergeRes.data } : { ok: false, error: mergeRes.error });
      return;
    }

    const wtDeleteMatch = req.method === 'DELETE' ? pathname.match(/^\/worktrees\/([^/]+)$/) : null;
    if (wtDeleteMatch) {
      let body = {};
      try { body = await readJson(req); } catch (_) { /* body optional */ }
      const id = decodeURIComponent(wtDeleteMatch[1]);
      const deleteBranch = url.searchParams.get('deleteBranch') === 'true' || Boolean(body && body.deleteBranch === true);
      const delRes = await removeManagedWorktree({ id, deleteBranch, stateDir: STATE_DIR, taskStore });
      sendJson(res, delRes.status, delRes.ok ? { ok: true, data: delRes.data } : { ok: false, error: delRes.error });
      return;
    }

    // -----------------------------------------------------------------------
    // Synchronous /ask, /probe, /cleanup, /permission
    // -----------------------------------------------------------------------
    if (req.method === 'POST' && pathname === '/ask') {
      let body;
      try { body = await readJson(req); } catch (e) { sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: String(e.message || e) } }); return; }
      const prompt = typeof body.prompt === 'string' ? body.prompt : '';
      if (!prompt.trim()) { sendJson(res, 400, { ok: false, error: { code: 'EMPTY_PROMPT', message: 'prompt 为空' } }); return; }
      if (prompt.length > 200000) { sendJson(res, 413, { ok: false, error: { code: 'PROMPT_TOO_LONG', message: 'prompt 超过 200000 字符' } }); return; }
      if (dailyQuotaExceeded()) {
        sendJson(res, 429, {
          ok: false,
          error: {
            code: 'DAILY_LIMIT_EXCEEDED',
            message: `已达到今日调用上限（${state.dailyAsks}/${settings.dailyLimit}），请明日再试或调整 GB_DAILY_LIMIT`,
          },
        });
        return;
      }
      const provider = normalizeProvider(body.provider, 'gemini');
      if (!provider) {
        sendJson(res, 400, { ok: false, error: { code: 'INVALID_PROVIDER', message: `provider 必须是 ${SUPPORTED_PROVIDERS.join(' / ')}` } });
        return;
      }
      const fbCheck = normalizeFallbackProviders(body.fallbackProviders, provider);
      if (!fbCheck.ok) {
        sendJson(res, 400, { ok: false, error: fbCheck.error });
        return;
      }
      let mode;
      if (body.mode !== undefined && body.mode !== null && body.mode !== '') {
        mode = normalizeMode(body.mode, null);
        if (!mode) {
          sendJson(res, 400, { ok: false, error: { code: 'INVALID_MODE', message: `mode 必须是 ${SUPPORTED_MODES.join(' / ')}` } });
          return;
        }
      }
      const attCheck = validateAttachments(body.attachments);
      if (!attCheck.ok) { sendJson(res, attCheck.status, { ok: false, error: attCheck.error }); return; }
      if (body.readOnly !== undefined && body.readOnly !== null && typeof body.readOnly !== 'boolean') {
        sendJson(res, 400, { ok: false, error: { code: 'INVALID_READ_ONLY', message: 'readOnly 必须是布尔值' } });
        return;
      }
      const askReadOnly = body.readOnly === true;
      if (askReadOnly && body.createWorktree === true) {
        sendJson(res, 400, { ok: false, error: { code: 'READ_ONLY_CONFLICT', message: 'readOnly: true 不能与 createWorktree: true 同时使用（创建 git worktree 会写入 .git 和磁盘）' } });
        return;
      }
      const timeoutMs = clamp(Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS, 5000, 600000);
      const newChat = body.newChat === true;
      const newTab = body.newTab === true;
      const payload = {
        prompt,
        provider,
        model: (typeof body.model === 'string' && body.model.trim()) ? body.model.trim().slice(0, 100) : undefined,
        thinkingLevel: (typeof body.thinkingLevel === 'string' && body.thinkingLevel.trim()) ? body.thinkingLevel.trim().slice(0, 50) : undefined,
        mode,
        timeoutMs,
        newChat,
        newTab,
        isolateTab: Boolean(newChat || newTab),
        maxPoolTabs: settings.maxPoolTabs,
        debug: body.debug === true,
        autoAllow: body.autoAllow !== false,
        readOnly: askReadOnly,
        stableMs: body.stableMs != null ? Number(body.stableMs) : undefined,
      };
      if (attCheck.items.length) payload.attachments = encodeAttachmentsForExt(attCheck.items);
      const result = await enqueue('ask', payload, timeoutMs, null, fbCheck.list);
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/probe') {
      let pb = {};
      try { pb = await readJson(req); } catch (_) { /* body optional */ }
      const provider = normalizeProvider(pb && pb.provider, 'gemini');
      if (!provider) {
        sendJson(res, 400, { ok: false, error: { code: 'INVALID_PROVIDER', message: `provider 必须是 ${SUPPORTED_PROVIDERS.join(' / ')}` } });
        return;
      }
      const wantModels = !!(pb && (pb.probeModelMenu || pb.probeModels));
      const result = await enqueue('probe', {
        provider,
        newTab: !!(pb && pb.newTab),
        probeModelMenu: wantModels,
        probeModels: wantModels,
      }, 45000);
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/cleanup') {
      try { await readJson(req); } catch (_) { /* body optional */ }
      const result = await enqueue('closeOurs', {}, 15000);
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && (pathname === '/permission' || pathname === '/click-permission')) {
      let body;
      try { body = await readJson(req); } catch (e) { sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: String((e && e.message) || e) } }); return; }
      const option = String((body && body.option) || '').toLowerCase();
      if (!['always', 'allow', 'once', 'deny'].includes(option)) { sendJson(res, 400, { ok: false, error: { code: 'BAD_OPTION', message: 'option 必须是 always / allow / once / deny' } }); return; }
      if (!body || body.confirm !== true) { sendJson(res, 400, { ok: false, error: { code: 'CONFIRM_REQUIRED', message: '需要 {"confirm":true} 才会点击权限按钮（先用 /probe 查看 permissionPrompt）' } }); return; }
      const result = await enqueue('clickPermission', { option, confirm: true }, 30000);
      sendJson(res, 200, result);
      return;
    }

    // -----------------------------------------------------------------------
    // Async Tasks & Workers API (+ SSE /tasks/:id/stream)
    // -----------------------------------------------------------------------
    if (req.method === 'POST' && pathname === '/tasks') {
      let body;
      try { body = await readJson(req); } catch (e) { sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: String((e && e.message) || e) } }); return; }
      const resp = await submitAsyncTask(body || {});
      sendJson(res, resp.status, resp.body);
      return;
    }

    if (req.method === 'GET' && pathname === '/tasks') {
      const limitParam = url.searchParams.get('limit');
      const limit = limitParam != null ? clamp(Number(limitParam) || 50, 1, 500) : 50;
      sendJson(res, 200, { ok: true, data: { tasks: taskStore.listTasks({ limit }) } });
      return;
    }

    const cancelMatch = req.method === 'POST' ? pathname.match(/^\/tasks\/([^/]+)\/cancel$/) : null;
    if (cancelMatch) {
      try { await readJson(req); } catch (_) { /* body optional */ }
      const taskId = decodeURIComponent(cancelMatch[1]);
      const task = taskStore.getTask(taskId);
      if (!task) {
        sendJson(res, 404, { ok: false, error: { code: 'TASK_NOT_FOUND', message: '任务不存在: ' + taskId } });
        return;
      }
      if (task.status !== 'queued') {
        sendJson(res, 409, { ok: false, error: { code: 'NOT_CANCELLABLE', message: '任务当前状态为 ' + task.status + '，无法取消' } });
        return;
      }
      const idx = state.queue.findIndex((j) => j.meta && j.meta.taskId === taskId);
      if (idx === -1) {
        sendJson(res, 409, { ok: false, error: { code: 'NOT_CANCELLABLE', message: '任务已开始执行，无法取消' } });
        return;
      }
      const [removed] = state.queue.splice(idx, 1);
      removed.cancelled = true;
      const updated = taskStore.markCancelled(taskId);
      removed.resolve({ ok: false, error: { code: 'CANCELLED', message: '任务已取消' } });
      sendJson(res, 200, { ok: true, data: updated });
      return;
    }

    const streamTaskMatch = req.method === 'GET' ? pathname.match(/^\/tasks\/([^/]+)\/stream$/) : null;
    if (streamTaskMatch) {
      const taskId = decodeURIComponent(streamTaskMatch[1]);
      const existing = taskStore.getTask(taskId, { refreshResult: true });
      if (!existing) {
        sendJson(res, 404, { ok: false, error: { code: 'TASK_NOT_FOUND', message: '任务不存在: ' + taskId } });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      const writeSse = (eventName, payloadObj) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(payloadObj)}\n\n`);
      };

      if (existing.progress) {
        writeSse('progress', {
          taskId: existing.taskId,
          status: existing.status,
          ...existing.progress,
          progress: existing.progress,
        });
      }

      if (taskStore.isTerminalStatus(existing.status)) {
        writeSse('done', {
          ok: existing.status === 'done',
          ...existing,
          data: existing,
        });
        res.end();
        return;
      }

      const keepalive = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(': keepalive\n\n');
        }
      }, 15000);
      if (keepalive.unref) keepalive.unref();

      let unsubscribe = () => {};
      const cleanup = () => {
        clearInterval(keepalive);
        unsubscribe();
      };

      unsubscribe = taskStore.subscribeTask(taskId, (evt) => {
        if (!evt) return;
        if (evt.type === 'progress' && evt.progress) {
          writeSse('progress', {
            taskId,
            status: (evt.task && evt.task.status) || 'running',
            ...evt.progress,
            progress: evt.progress,
          });
        } else if (evt.type === 'done') {
          const latest = taskStore.getTask(taskId, { refreshResult: true }) || evt.task;
          writeSse('done', {
            ok: latest && latest.status === 'done',
            ...latest,
            data: latest,
          });
          cleanup();
          if (!res.writableEnded && !res.destroyed) res.end();
        }
      });

      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    const waitTaskMatch = req.method === 'GET' ? pathname.match(/^\/tasks\/([^/]+)\/wait$/) : null;
    if (waitTaskMatch) {
      const taskId = decodeURIComponent(waitTaskMatch[1]);
      const existing = taskStore.getTask(taskId, { refreshResult: true });
      if (!existing) {
        sendJson(res, 404, { ok: false, error: { code: 'TASK_NOT_FOUND', message: '任务不存在: ' + taskId } });
        return;
      }
      const timeoutParam = url.searchParams.get('timeoutMs');
      const parsedTimeout = timeoutParam != null && timeoutParam !== '' ? Number(timeoutParam) : DEFAULT_TASK_TIMEOUT_MS;
      const waitMs = clamp(Number.isFinite(parsedTimeout) ? parsedTimeout : DEFAULT_TASK_TIMEOUT_MS, 1000, 1200000);
      if (typeof res.setTimeout === 'function') res.setTimeout(waitMs + 30000);
      const abortCtrl = new AbortController();
      const onReqClose = () => {
        if (!req.complete) abortCtrl.abort();
      };
      const onResClose = () => {
        if (!res.writableEnded) abortCtrl.abort();
      };
      req.on('close', onReqClose);
      res.on('close', onResClose);
      try {
        const { task, timedOut } = await taskStore.waitForTask(taskId, waitMs, abortCtrl.signal);
        if (abortCtrl.signal.aborted || res.writableEnded || res.destroyed) return;
        sendJson(res, 200, { ok: true, data: task, timedOut: !!timedOut });
      } finally {
        req.off('close', onReqClose);
        res.off('close', onResClose);
      }
      return;
    }

    const taskMatch = req.method === 'GET' ? pathname.match(/^\/tasks\/([^/]+)$/) : null;
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      const task = taskStore.getTask(taskId, { refreshResult: true });
      if (!task) {
        sendJson(res, 404, { ok: false, error: { code: 'TASK_NOT_FOUND', message: '任务不存在: ' + taskId } });
        return;
      }
      sendJson(res, 200, { ok: true, data: task });
      return;
    }

    if (req.method === 'GET' && pathname === '/workers') {
      sendJson(res, 200, { ok: true, data: { workers: taskStore.listWorkers() } });
      return;
    }

    const followupMatch = req.method === 'POST' ? pathname.match(/^\/workers\/([^/]+)\/followup$/) : null;
    if (followupMatch) {
      const workerId = decodeURIComponent(followupMatch[1]);
      const worker = taskStore.getWorker(workerId);
      if (!worker) {
        sendJson(res, 404, { ok: false, error: { code: 'WORKER_NOT_FOUND', message: 'Worker 不存在: ' + workerId } });
        return;
      }
      let body;
      try { body = await readJson(req); } catch (e) { sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: String((e && e.message) || e) } }); return; }
      const resp = await submitAsyncTask(body || {}, { forcedWorker: worker, forceFollowup: true });
      sendJson(res, resp.status, resp.body);
      return;
    }

    const workerMatch = req.method === 'GET' ? pathname.match(/^\/workers\/([^/]+)$/) : null;
    if (workerMatch) {
      const workerId = decodeURIComponent(workerMatch[1]);
      const worker = taskStore.getWorker(workerId);
      if (!worker) {
        sendJson(res, 404, { ok: false, error: { code: 'WORKER_NOT_FOUND', message: 'Worker 不存在: ' + workerId } });
        return;
      }
      sendJson(res, 200, { ok: true, data: worker });
      return;
    }

    sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知接口: ' + req.method + ' ' + pathname } });
  } catch (e) {
    log('http handler error', e);
    try { sendJson(res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message: String((e && e.message) || e) } }); } catch (_) { /* ignore */ }
  }
});

server.on('upgrade', (req, socket) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!hostAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined) {
      const originStr = Array.isArray(rawOrigin) ? rawOrigin[0] : String(rawOrigin);
      if (!isAllowedLoopbackOrExtOrigin(originStr, PORT)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      const originStr = rawOrigin !== undefined ? (Array.isArray(rawOrigin) ? rawOrigin[0] : String(rawOrigin)) : '';
      if (!isExtensionOrigin(originStr)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    if (TOKEN && !safeTokenEqual(url.searchParams.get('token') || '', TOKEN)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n'
    );
    const ws = new MiniWebSocket(socket);
    attachExtension(ws, req);
  } catch (e) {
    log('upgrade error', e);
    try { socket.destroy(); } catch (_) { /* ignore */ }
  }
});

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(
      `端口 ${PORT} 已被占用。请运行 "node scripts/setup.mjs" 自动发现空闲端口并同步写入 extension/relay-defaults.json（浏览器扩展将自动读取并重连），或停止占用该端口的进程 / 设置 GB_PORT。`
    );
  } else {
    console.error('服务启动失败:', e);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('Gemini Bridge relay v' + VERSION);
  console.log('  Web UI   : http://' + HOST + ':' + PORT + '/');
  console.log('  HTTP API : http://' + HOST + ':' + PORT + '  (GET /status, GET|POST /config, GET|POST /worker-browser/*, GET|POST|DELETE /projects, GET|POST|DELETE /worktrees, POST /tasks, GET /tasks/:id/wait|stream, POST /ask, POST /probe)');
  console.log('  Gateway  : http://' + HOST + ':' + PORT + '/v1  (GET /v1/models, POST /v1/chat/completions, POST /v1/messages)');
  console.log('  Extension: ws://' + HOST + ':' + PORT + '/ws  (maxConcurrency=' + settings.maxConcurrency + ', maxPoolTabs=' + settings.maxPoolTabs + ')');
  console.log('  Pacing   : ask interval ' + settings.minIntervalMs + 'ms + random 0..' + settings.jitterMs + 'ms, daily limit ' + (settings.dailyLimit > 0 ? settings.dailyLimit : 'unlimited'));
  console.log('  Workspace: ' + settings.workspaceDir + ' (remote-mcp port ' + settings.remoteMcpPort + ', mode ' + (settings.remoteMcpReadOnly ? 'READ-ONLY' : 'FULL ACCESS') + ')');
  console.log('  Token    : ' + (TOKEN ? 'required (GB_TOKEN)' : 'not set (loopback + Origin/CSRF guarded)'));
  console.log('等待浏览器扩展连接…（支持专用工作浏览器 + 多标签并发池 + 自动故障转移：Gemini / ChatGPT / Claude / DeepSeek / Kimi / Grok）');
  if (settings.workerBrowserKeepAlive === true && process.env.GB_DISABLE_BROWSER_AUTOSTART !== '1') {
    browserManager.start({
      minimized: settings.workerBrowserMinimized,
      keepAlive: true,
      openConsole: false,
    }).catch((err) => {
      log('startup worker-browser auto-start failed:', err && err.message);
    });
  }
});

function shutdown() {
  log('shutting down');
  browserManager.shutdown();
  tunnelManager.killSync();
  killRemoteMcpSync();
  server.close();
  for (const s of state.sessions.values()) {
    try { s.ws.close(1001, 'relay shutting down'); } catch (_) { /* ignore */ }
  }
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
