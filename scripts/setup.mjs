#!/usr/bin/env node
// Gemini Bridge - One-shot cross-platform setup script for agents and humans.
// Zero dependencies. Safe to re-run (idempotent).
//
// Usage:
//   node scripts/setup.mjs [--agent auto|antigravity|cursor|claude|codex|all|none]
//                          [--prefix @workspace] [--connector <@name|builtin|none>]
//                          [--prefix-scope <always|coding>] [--workspace <dir>] [--port 8765]
//                          [--max-concurrency <1..8>] [--launch-browser] [--keepalive-browser]
//                          [--browser auto|edge|chrome|chromium|brave]
//                          [--daemon] [--generate-token] [--token <tok>]
//                          [--install-runtime] [--target-home <dir>]
//                          [--no-start] [--no-write-ext-defaults] [--json]

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installDaemon } from './daemon.mjs';
import { createBrowserManager, SUPPORTED_BROWSER_PREFERENCES } from '../relay/browser.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_PORT = 8765;
const CANDIDATE_PORTS = [8765, 8767, 8768, 8769, 8770, 18765];
const RUNTIME_ITEMS = [
  'extension',
  'relay',
  'remote-mcp',
  'mcp',
  'agent',
  'scripts',
  'SKILL.md',
  'package.json',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isEphemeralNpxPath(dirPath) {
  const norm = String(dirPath || '').replace(/\\/g, '/');
  return norm.includes('/_npx/');
}

function parseArgs(argv) {
  const envPortRaw = process.env.GB_PORT;
  const envPort = envPortRaw !== undefined && String(envPortRaw).trim() !== '' ? Number(envPortRaw) : null;
  const opts = {
    agent: 'auto',
    prefix: process.env.GB_PROMPT_PREFIX || '',
    prefixExplicit: false,
    connector: '',
    prefixScope: '',
    workspace: process.env.GB_WORKSPACE_DIR ? path.resolve(process.env.GB_WORKSPACE_DIR) : '',
    workspaceExplicit: false,
    port: Number.isInteger(envPort) && envPort > 0 ? envPort : DEFAULT_PORT,
    portExplicit: false,
    maxConcurrency: null,
    launchBrowser: false,
    keepaliveBrowser: false,
    browser: '',
    browserMinimized: null,
    startRelay: true,
    writeExtDefaults: true,
    daemon: false,
    generateToken: false,
    token: process.env.GB_TOKEN ? String(process.env.GB_TOKEN).trim() : '',
    installRuntime: false,
    noInstallRuntime: false,
    targetHome: '',
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error('Missing value for ' + a);
      return argv[++i];
    };
    if (a === '--agent') opts.agent = String(next()).trim().toLowerCase();
    else if (a === '--prefix') { opts.prefix = String(next()).trim(); opts.prefixExplicit = true; }
    else if (a === '--connector') opts.connector = String(next()).trim();
    else if (a === '--prefix-scope') opts.prefixScope = String(next()).trim().toLowerCase();
    else if (a === '--workspace') { opts.workspace = path.resolve(String(next()).trim()); opts.workspaceExplicit = true; }
    else if (a === '--port') {
      opts.port = Number(next());
      opts.portExplicit = true;
    } else if (a === '--max-concurrency') {
      opts.maxConcurrency = Number(next());
    } else if (a === '--launch-browser') {
      opts.launchBrowser = true;
    } else if (a === '--keepalive-browser') {
      opts.keepaliveBrowser = true;
    } else if (a === '--browser') {
      opts.browser = String(next()).trim().toLowerCase();
    } else if (a === '--minimized') {
      opts.browserMinimized = true;
    } else if (a === '--visible' || a === '--no-minimized') {
      opts.browserMinimized = false;
    } else if (a === '--daemon') opts.daemon = true;
    else if (a === '--generate-token') opts.generateToken = true;
    else if (a === '--token') opts.token = String(next()).trim();
    else if (a === '--install-runtime') opts.installRuntime = true;
    else if (a === '--no-install-runtime') opts.noInstallRuntime = true;
    else if (a === '--target-home') opts.targetHome = path.resolve(String(next()).trim());
    else if (a === '--no-start') opts.startRelay = false;
    else if (a === '--no-write-ext-defaults') opts.writeExtDefaults = false;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write(
        'Gemini Bridge Setup\n\n' +
        'Usage:\n' +
        '  node scripts/setup.mjs [--agent auto|antigravity|cursor|claude|codex|all|none]\n' +
        '                         [--prefix @workspace] [--connector <@name|builtin|none>]\n' +
        '                         [--prefix-scope <always|coding>] [--workspace <dir>] [--port 8765]\n' +
        '                         [--max-concurrency <1..8>] [--launch-browser] [--keepalive-browser]\n' +
        '                         [--browser auto|edge|chrome|chromium|brave]\n' +
        '                         [--daemon] [--generate-token] [--token <tok>]\n' +
        '                         [--install-runtime] [--target-home <dir>]\n' +
        '                         [--no-start] [--no-write-ext-defaults] [--json]\n'
      );
      process.exit(0);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error('Invalid --port value: ' + opts.port);
  }
  if (opts.maxConcurrency !== null && (!Number.isInteger(opts.maxConcurrency) || opts.maxConcurrency < 1 || opts.maxConcurrency > 8)) {
    throw new Error('Invalid --max-concurrency value: ' + opts.maxConcurrency + ' (expected integer 1..8)');
  }
  if (opts.browser && !SUPPORTED_BROWSER_PREFERENCES.includes(opts.browser)) {
    throw new Error('Invalid --browser value: ' + opts.browser + ' (expected ' + SUPPORTED_BROWSER_PREFERENCES.join(', ') + ')');
  }
  if (opts.prefixScope && opts.prefixScope !== 'always' && opts.prefixScope !== 'coding') {
    throw new Error('Invalid --prefix-scope value: ' + opts.prefixScope + ' (expected always or coding)');
  }
  return opts;
}

function copyRuntimeToHome(srcRoot, homeDir) {
  const destRoot = path.join(homeDir, '.gemini-bridge', 'runtime');
  if (path.resolve(srcRoot) === path.resolve(destRoot)) {
    return destRoot;
  }
  fs.mkdirSync(destRoot, { recursive: true });
  for (const item of RUNTIME_ITEMS) {
    const src = path.join(srcRoot, item);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(destRoot, item);
    fs.cpSync(src, dst, { recursive: true, force: true });
  }
  return destRoot;
}

async function fetchStatus(baseUrl, token = '') {
  try {
    const headers = token ? { 'x-bridge-token': token } : {};
    const res = await fetch(baseUrl + '/status', { headers, signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const json = await res.json();
    if (
      json &&
      json.ok === true &&
      json.data &&
      Array.isArray(json.data.supportedProviders) &&
      typeof json.data.extensionConnected === 'boolean'
    ) {
      return json.data;
    }
    return null;
  } catch (_) {
    return null;
  }
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    try {
      srv.listen({ port, host, exclusive: true });
    } catch (_) {
      resolve(false);
    }
  });
}

async function resolveRelayPort(opts, token) {
  const initialBaseUrl = 'http://127.0.0.1:' + opts.port;
  const initialStatus = await fetchStatus(initialBaseUrl, token);
  if (initialStatus) {
    return { port: opts.port, status: initialStatus, portAutoSelected: false };
  }

  const initialFree = await isPortFree(opts.port);
  if (initialFree) {
    return { port: opts.port, status: null, portAutoSelected: false };
  }

  // Port is occupied by a non-Gemini-Bridge service.
  if (opts.portExplicit || opts.port !== DEFAULT_PORT) {
    if (opts.startRelay) {
      throw new Error(
        'Port ' + opts.port + ' is already occupied by another process (not Gemini Bridge). ' +
        'Choose another --port or omit --port to auto-select a free port.'
      );
    }
    return { port: opts.port, status: null, portAutoSelected: false };
  }

  for (const candidate of CANDIDATE_PORTS) {
    if (candidate === opts.port) continue;
    const candidateBaseUrl = 'http://127.0.0.1:' + candidate;
    const candidateStatus = await fetchStatus(candidateBaseUrl, token);
    if (candidateStatus) {
      return { port: candidate, status: candidateStatus, portAutoSelected: true };
    }
    if (await isPortFree(candidate)) {
      return { port: candidate, status: null, portAutoSelected: true };
    }
  }

  throw new Error(
    'All candidate relay ports (' + CANDIDATE_PORTS.join(', ') + ') are occupied by non-Gemini-Bridge services. ' +
    'Pass --port <port> explicitly.'
  );
}

function parseConnectorFlag(raw) {
  if (!raw || !String(raw).trim()) return null;
  const s = String(raw).trim();
  const lower = s.toLowerCase();
  if (lower === 'none') {
    return { workspaceMcpMode: 'none', externalConnector: '' };
  }
  if (lower === 'builtin') {
    return { workspaceMcpMode: 'builtin' };
  }
  const clean = s === '@' ? '' : (s.startsWith('@') ? s : '@' + s);
  if (!clean) return null;
  return { workspaceMcpMode: 'external', externalConnector: clean };
}

export function buildExternalMcpRecommendation({
  detectedExternalMcps = [],
  workspaceMcpMode = 'builtin',
  externalConnector = '',
  connectorExplicit = false,
} = {}) {
  if (connectorExplicit) return null;
  if (workspaceMcpMode !== 'builtin' || externalConnector) return null;
  if (!Array.isArray(detectedExternalMcps) || detectedExternalMcps.length === 0) return null;
  const preferred = detectedExternalMcps.find((n) => String(n).toLowerCase() === 'webcodex') || detectedExternalMcps[0];
  const clean = String(preferred || '').trim().replace(/^@+/, '');
  if (!clean) return null;
  const connector = '@' + clean;
  const command = 'node scripts/setup.mjs --connector ' + connector + ' --prefix-scope coding';
  return {
    recommendedConnector: connector,
    workspaceMcpMode: 'external',
    prefixScope: 'coding',
    command,
    message:
      'Detected existing external MCP ' + connector +
      (detectedExternalMcps.length > 1 ? ' (all: ' + detectedExternalMcps.map((n) => '@' + n).join(', ') + ')' : '') +
      ' while current mode is "builtin". ' +
      'To reuse ' + connector + ' for coding tasks without configuring built-in Workspace MCP (port 8766 + tunnel), run: ' +
      command,
  };
}

export function buildLinuxDisplayHint({
  platform = process.platform,
  env = process.env,
  launchingBrowser = false,
  workerBrowserResult = null,
} = {}) {
  if (platform !== 'linux') return null;
  const display = env && env.DISPLAY ? String(env.DISPLAY).trim() : '';
  const wayland = env && env.WAYLAND_DISPLAY ? String(env.WAYLAND_DISPLAY).trim() : '';
  const xauthority = env && env.XAUTHORITY ? String(env.XAUTHORITY).trim() : '';
  const missingDisplay = !display && !wayland;
  const missingXauth = Boolean(display) && !xauthority;
  const launchFailed = Boolean(
    workerBrowserResult &&
    (workerBrowserResult.ok === false || (workerBrowserResult.running === false && !workerBrowserResult.dryRun))
  );

  if (!launchingBrowser && !launchFailed) return null;

  const missing = [];
  if (missingDisplay) missing.push('DISPLAY/WAYLAND_DISPLAY');
  if ((missingDisplay || launchFailed) && missingXauth) missing.push('XAUTHORITY');
  if (missingDisplay && !missing.includes('XAUTHORITY') && !xauthority) missing.push('XAUTHORITY');
  if (missing.length === 0) return null;

  return (
    'Linux GUI environment missing ' + missing.join(' and ') +
    ' while launching the Dedicated Worker Browser. ' +
    'Headless/SSH shells cannot open a visible browser window without a desktop display. ' +
    'Export DISPLAY/XAUTHORITY from your active desktop session, or install the user daemon ' +
    '(`node scripts/daemon.mjs install`) so systemd --user inherits GUI env via PassEnvironment.'
  );
}

function detectExternalMcpNames(homeDir) {
  const names = [];
  const seen = new Set();
  const files = [
    path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(homeDir, '.cursor', 'mcp.json'),
    path.join(homeDir, '.claude.json'),
  ];
  const recordKeys = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const rawKey of Object.keys(obj)) {
      if (typeof rawKey !== 'string') continue;
      const clean = rawKey.trim().replace(/^@+/, '');
      if (!clean || clean.length > 80 || /[\s\r\n\0]/.test(clean)) continue;
      if (clean.toLowerCase().startsWith('gemini-bridge')) continue;
      if (!seen.has(clean)) {
        seen.add(clean);
        names.push(clean);
      }
    }
  };
  for (const fp of files) {
    try {
      if (!fs.existsSync(fp)) continue;
      const st = fs.statSync(fp);
      if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
      const raw = fs.readFileSync(fp, 'utf8').trim();
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      recordKeys(parsed.mcpServers);
      if (fp.endsWith('.claude.json') && parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)) {
        for (const pVal of Object.values(parsed.projects)) {
          if (pVal && typeof pVal === 'object' && !Array.isArray(pVal)) {
            recordKeys(pVal.mcpServers);
          }
        }
      }
    } catch (_) {
      // Ignore unreadable or invalid JSON config files
    }
  }
  return names;
}

function persistStateSettingsOffline(activeRoot, patch) {
  const stateDir = process.env.GB_STATE_DIR
    ? path.resolve(process.env.GB_STATE_DIR)
    : path.join(activeRoot, '.gemini-bridge');
  const stateFile = path.join(stateDir, 'state.json');
  fs.mkdirSync(stateDir, { recursive: true });
  let parsed = {};
  try {
    if (fs.existsSync(stateFile)) {
      const raw = fs.readFileSync(stateFile, 'utf8').trim();
      if (raw) parsed = JSON.parse(raw);
    }
  } catch (_) {
    parsed = {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  const prevSettings = (parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings))
    ? parsed.settings
    : {};
  parsed.version = parsed.version || 2;
  parsed.updatedAt = Date.now();
  parsed.settings = { ...prevSettings, ...patch };
  if (!Array.isArray(parsed.worktrees)) parsed.worktrees = [];
  if (!Array.isArray(parsed.workers)) parsed.workers = [];
  if (!Array.isArray(parsed.tasks)) parsed.tasks = [];
  fs.writeFileSync(stateFile, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
}

async function patchRunningRelayConfig(baseUrl, token, patch) {
  try {
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-bridge-token'] = token;
    const res = await fetch(baseUrl + '/config', {
      method: 'POST',
      headers,
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch (_) {
    return false;
  }
}

function startRelayDetached({
  rootDir,
  relayEntry,
  port,
  prefix,
  workspace,
  token,
  connectorConfig,
  prefixScope,
  maxConcurrency,
  keepaliveBrowser,
  browser,
}) {
  const env = { ...process.env, GB_PORT: String(port) };
  if (prefix) env.GB_PROMPT_PREFIX = prefix;
  if (workspace) env.GB_WORKSPACE_DIR = workspace;
  if (token) env.GB_TOKEN = token;
  if (connectorConfig) {
    env.GB_WORKSPACE_MCP_MODE = connectorConfig.workspaceMcpMode;
    if (connectorConfig.externalConnector !== undefined) {
      env.GB_EXTERNAL_CONNECTOR = connectorConfig.externalConnector;
    }
  }
  if (prefixScope) env.GB_PREFIX_SCOPE = prefixScope;
  if (maxConcurrency !== null && maxConcurrency !== undefined) {
    env.GB_MAX_CONCURRENCY = String(maxConcurrency);
  }
  if (keepaliveBrowser) {
    env.GB_WORKER_BROWSER_KEEPALIVE = '1';
    env.GB_WORKER_BROWSER_AUTOLAUNCH = '1';
  }
  if (browser) {
    env.GB_WORKER_BROWSER = browser;
  }
  const child = spawn(process.execPath, [relayEntry], {
    cwd: rootDir,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child.pid;
}

async function startWorkerBrowserOnRelay(baseUrl, token, payload) {
  try {
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-bridge-token'] = token;
    const res = await fetch(baseUrl + '/worker-browser/start', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(5000),
    });
    const json = await res.json();
    return json && (json.data || json);
  } catch (_) {
    return null;
  }
}

function mergeJsonMcpConfig(configPath, serverEntry) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  let cfg = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw) {
      cfg = JSON.parse(raw);
    }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object' || Array.isArray(cfg.mcpServers)) {
    cfg.mcpServers = {};
  }
  cfg.mcpServers['gemini-bridge-worker'] = serverEntry;
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function installSkillFile(skillSrc, destPath) {
  if (!fs.existsSync(skillSrc)) return false;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(skillSrc, destPath);
  return true;
}

function toForwardSlash(p) {
  return p.replace(/\\/g, '/');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const majorNode = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(majorNode) || majorNode < 18) {
    throw new Error('Node.js >= 18 is required (current: ' + process.versions.node + ')');
  }

  const home = opts.targetHome || os.homedir();
  const shouldInstallRuntime = opts.installRuntime || (!opts.noInstallRuntime && isEphemeralNpxPath(ROOT));
  const activeRoot = shouldInstallRuntime ? copyRuntimeToHome(ROOT, home) : ROOT;
  const activeExtDir = path.join(activeRoot, 'extension');
  const activeExtDefaultsFile = path.join(activeExtDir, 'relay-defaults.json');
  const activeRelayEntry = path.join(activeRoot, 'relay', 'server.mjs');
  const activeMcpEntry = path.join(activeRoot, 'mcp', 'server.mjs');
  const activeSkillSrc = path.join(activeRoot, 'SKILL.md');

  const relayToken = opts.generateToken
    ? (opts.token || crypto.randomBytes(24).toString('hex'))
    : opts.token;

  const resolved = await resolveRelayPort(opts, relayToken);
  const chosenPort = resolved.port;
  const portAutoSelected = resolved.portAutoSelected;
  const baseUrl = 'http://127.0.0.1:' + chosenPort;
  let status = resolved.status;
  let startedPid = null;

  const connectorConfig = parseConnectorFlag(opts.connector);
  const configPatch = {};
  if (opts.prefixExplicit) configPatch.defaultPromptPrefix = opts.prefix;
  if (opts.workspaceExplicit) configPatch.workspaceDir = opts.workspace;
  if (connectorConfig) {
    configPatch.workspaceMcpMode = connectorConfig.workspaceMcpMode;
    if (connectorConfig.externalConnector !== undefined) {
      configPatch.externalConnector = connectorConfig.externalConnector;
    }
  }
  if (opts.prefixScope) {
    configPatch.prefixScope = opts.prefixScope;
  }
  if (opts.maxConcurrency !== null) {
    configPatch.maxConcurrency = opts.maxConcurrency;
  }
  if (opts.keepaliveBrowser) {
    configPatch.workerBrowserKeepAlive = true;
    configPatch.workerBrowserAutoLaunch = true;
  }
  if (opts.browser) {
    configPatch.workerBrowserPreferred = opts.browser;
  }
  if (opts.browserMinimized !== null) {
    configPatch.workerBrowserMinimized = opts.browserMinimized;
  }

  // Write extension/relay-defaults.json BEFORE auto-launching browser so unpacked extension picks up chosenPort immediately
  let extensionDefaultsWritten = false;
  if (opts.writeExtDefaults) {
    const wsRelayUrl = 'ws://127.0.0.1:' + chosenPort + '/ws';
    fs.mkdirSync(path.dirname(activeExtDefaultsFile), { recursive: true });
    const defaultsContent = relayToken
      ? ('{ "relayUrl": ' + JSON.stringify(wsRelayUrl) + ', "relayToken": ' + JSON.stringify(relayToken) + ' }\n')
      : ('{ "relayUrl": ' + JSON.stringify(wsRelayUrl) + ' }\n');
    fs.writeFileSync(activeExtDefaultsFile, defaultsContent, 'utf8');
    extensionDefaultsWritten = true;
  }

  if (!status && opts.startRelay) {
    startedPid = startRelayDetached({
      rootDir: activeRoot,
      relayEntry: activeRelayEntry,
      port: chosenPort,
      prefix: opts.prefix,
      workspace: opts.workspace,
      token: relayToken,
      connectorConfig,
      prefixScope: opts.prefixScope,
      maxConcurrency: opts.maxConcurrency,
      keepaliveBrowser: opts.keepaliveBrowser,
      browser: opts.browser,
    });
    for (let i = 0; i < 25; i++) {
      await sleep(200);
      status = await fetchStatus(baseUrl, relayToken);
      if (status) break;
    }
  }

  if (status && Object.keys(configPatch).length > 0) {
    await patchRunningRelayConfig(baseUrl, relayToken, configPatch);
    status = (await fetchStatus(baseUrl, relayToken)) || status;
  } else if (!status && Object.keys(configPatch).length > 0) {
    persistStateSettingsOffline(activeRoot, configPatch);
  }

  let workerBrowserResult = null;
  const launchingBrowser = Boolean(opts.launchBrowser || (opts.keepaliveBrowser && status));
  if (launchingBrowser) {
    const wbPayload = {
      ...(opts.browser ? { browser: opts.browser } : {}),
      minimized: opts.browserMinimized !== null ? opts.browserMinimized : true,
      ...(opts.keepaliveBrowser ? { keepAlive: true } : {}),
      openProviders: ['gemini'],
    };
    if (status) {
      workerBrowserResult = await startWorkerBrowserOnRelay(baseUrl, relayToken, wbPayload);
      for (let i = 0; i < 15; i++) {
        await sleep(200);
        const refreshed = await fetchStatus(baseUrl, relayToken);
        if (refreshed) status = refreshed;
        if (status && status.extensionConnected) break;
      }
    } else if (opts.launchBrowser) {
      const mgr = createBrowserManager({ extensionDir: activeExtDir, port: chosenPort });
      workerBrowserResult = await mgr.start(wbPayload);
    }
  }

  let daemonResult = null;
  if (opts.daemon) {
    daemonResult = await installDaemon({
      port: chosenPort,
      prefix: opts.prefix,
      workspace: opts.workspace,
      token: relayToken,
      rootDir: activeRoot,
      targetHome: home,
    });
  }

  const mcpServerEntry = {
    command: toForwardSlash(process.execPath),
    args: [toForwardSlash(activeMcpEntry)],
    env: {
      GB_RELAY: baseUrl,
      ...(opts.prefix ? { GB_PROMPT_PREFIX: opts.prefix } : {}),
      ...(relayToken ? { GB_TOKEN: relayToken } : {}),
    },
  };

  const mcpConfigured = [];
  const skillInstalled = [];
  const cliHints = [];

  const want = (name) => {
    if (opts.agent === 'none') return false;
    if (opts.agent === 'all') return true;
    if (opts.agent === name) return true;
    return opts.agent === 'auto';
  };

  // 1) Antigravity (~/.gemini/config/mcp_config.json + ~/.agents/skills/gemini-bridge/SKILL.md)
  const agyDir = path.join(home, '.gemini', 'config');
  if (want('antigravity') && (opts.agent !== 'auto' || fs.existsSync(agyDir))) {
    const p = path.join(agyDir, 'mcp_config.json');
    mergeJsonMcpConfig(p, mcpServerEntry);
    mcpConfigured.push({ agent: 'antigravity', path: p });
    const skillDest = path.join(home, '.agents', 'skills', 'gemini-bridge', 'SKILL.md');
    if (installSkillFile(activeSkillSrc, skillDest)) skillInstalled.push(skillDest);
  }

  // 2) Cursor (~/.cursor/mcp.json)
  const cursorDir = path.join(home, '.cursor');
  if (want('cursor') && (opts.agent !== 'auto' || fs.existsSync(cursorDir))) {
    const p = path.join(cursorDir, 'mcp.json');
    mergeJsonMcpConfig(p, mcpServerEntry);
    mcpConfigured.push({ agent: 'cursor', path: p });
  }

  // 3) Claude Code skill + CLI registration hint
  const claudeDir = path.join(home, '.claude');
  if (want('claude') && (opts.agent !== 'auto' || fs.existsSync(claudeDir))) {
    const skillDest = path.join(claudeDir, 'skills', 'gemini-bridge', 'SKILL.md');
    if (installSkillFile(activeSkillSrc, skillDest)) skillInstalled.push(skillDest);
    cliHints.push(
      'claude mcp add gemini-bridge-worker' +
      ' -e GB_RELAY=' + baseUrl +
      (opts.prefix ? ' -e GB_PROMPT_PREFIX=' + opts.prefix : '') +
      (relayToken ? ' -e GB_TOKEN=' + relayToken : '') +
      ' -- node "' + toForwardSlash(activeMcpEntry) + '"'
    );
  }

  // 4) Codex CLI hint
  const codexDir = path.join(home, '.codex');
  if (want('codex') && (opts.agent !== 'auto' || fs.existsSync(codexDir))) {
    cliHints.push(
      'codex mcp add gemini-bridge-worker' +
      ' --env GB_RELAY=' + baseUrl +
      (opts.prefix ? ' --env GB_PROMPT_PREFIX=' + opts.prefix : '') +
      (relayToken ? ' --env GB_TOKEN=' + relayToken : '') +
      ' -- node "' + toForwardSlash(activeMcpEntry) + '"'
    );
  }

  const detectedExternalMcps = detectExternalMcpNames(home);
  const effectiveWorkspaceMcpMode = (status && status.workspaceMcpMode) || (connectorConfig && connectorConfig.workspaceMcpMode) || 'builtin';
  const effectiveExternalConnector = (status && typeof status.externalConnector === 'string' ? status.externalConnector : '') || (connectorConfig && connectorConfig.externalConnector) || '';
  const externalMcpRecommendation = buildExternalMcpRecommendation({
    detectedExternalMcps,
    workspaceMcpMode: effectiveWorkspaceMcpMode,
    externalConnector: effectiveExternalConnector,
    connectorExplicit: Boolean(connectorConfig),
  });
  const linuxDisplayHint = buildLinuxDisplayHint({
    launchingBrowser,
    workerBrowserResult,
  });
  const webUiUrl = baseUrl + '/';
  const report = {
    ok: true,
    nodeVersion: process.versions.node,
    rootDir: activeRoot,
    runtimeInstalled: shouldInstallRuntime,
    extensionDir: activeExtDir,
    workspaceDir: opts.workspace || null,
    workspaceMcpMode: effectiveWorkspaceMcpMode,
    externalConnector: effectiveExternalConnector,
    prefixScope: (status && status.prefixScope) || opts.prefixScope || 'always',
    detectedExternalMcps,
    externalMcpRecommendation,
    linuxDisplayHint,
    port: chosenPort,
    portAutoSelected,
    tokenGenerated: !!opts.generateToken,
    tokenConfigured: !!relayToken,
    extensionDefaultsWritten,
    relayUrl: baseUrl,
    webUiUrl,
    relayRunning: !!status,
    relayStartedPid: startedPid,
    relayVersion: status ? status.version : null,
    maxConcurrency: (status && status.maxConcurrency) || opts.maxConcurrency || 3,
    maxPoolTabs: (status && status.maxPoolTabs) || 6,
    workerBrowser: workerBrowserResult || (status && status.workerBrowser) || null,
    extensionConnected: !!(status && status.extensionConnected),
    extensionVersion: (status && status.extension && status.extension.hello && status.extension.hello.version) || null,
    supportedProviders: (status && status.supportedProviders) || ['gemini', 'chatgpt', 'claude', 'deepseek', 'kimi', 'grok'],
    daemon: daemonResult,
    mcpConfigured,
    skillInstalled,
    cliHints,
    manualStepRequired: !(status && status.extensionConnected),
    manualStepInstruction: !(status && status.extensionConnected)
      ? 'Open chrome://extensions or edge://extensions, enable Developer mode, click "Load unpacked", select: ' + activeExtDir + ' (or run `npx gemini-bridge launch-browser`), then open https://gemini.google.com (or https://chatgpt.com). The extension will connect to ' + baseUrl + ' automatically.'
      : null,
  };

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  process.stdout.write('=== Gemini Bridge Setup ===\n');
  process.stdout.write('Node.js      : v' + report.nodeVersion + '\n');
  if (shouldInstallRuntime) {
    process.stdout.write('RuntimeDir   : ' + activeRoot + ' (copied from npx cache)\n');
  }
  process.stdout.write(
    'Relay        : ' +
    (report.relayRunning ? 'ONLINE (' + baseUrl + ', v' + report.relayVersion + ')' : 'OFFLINE (' + baseUrl + ')') +
    (portAutoSelected ? ' [auto-selected port ' + chosenPort + ']' : '') +
    (startedPid ? ' [started PID ' + startedPid + ']' : '') +
    '\n'
  );
  process.stdout.write('Web UI       : ' + report.webUiUrl + '\n');
  if (report.workspaceDir) {
    process.stdout.write('Workspace    : ' + report.workspaceDir + '\n');
  }
  process.stdout.write(
    'MCP Mode     : ' + report.workspaceMcpMode +
    (report.externalConnector ? ' (' + report.externalConnector + ', scope=' + report.prefixScope + ')' : ' (scope=' + report.prefixScope + ')') +
    '\n'
  );
  if (detectedExternalMcps.length > 0) {
    process.stdout.write('External MCPs: ' + detectedExternalMcps.map((n) => '@' + n).join(', ') + '\n');
  }
  if (externalMcpRecommendation) {
    process.stdout.write('MCP Recommend: ' + externalMcpRecommendation.message + '\n');
  }
  if (linuxDisplayHint) {
    process.stdout.write('Display Hint : ' + linuxDisplayHint + '\n');
  }
  if (relayToken) {
    process.stdout.write('Relay Token  : configured' + (opts.generateToken ? ' (newly generated)' : '') + '\n');
  }
  if (daemonResult) {
    process.stdout.write(
      'Daemon       : ' + daemonResult.serviceFile +
      (daemonResult.enabled ? ' [enabled]' : ' [file generated]') + '\n'
    );
    if (daemonResult.hint) process.stdout.write('Daemon Hint  : ' + daemonResult.hint + '\n');
  }
  process.stdout.write('Extension    : ' + (report.extensionConnected ? 'CONNECTED (v' + report.extensionVersion + ')' : 'NOT CONNECTED') + ' [maxConcurrency=' + report.maxConcurrency + ']\n');
  if (report.workerBrowser && report.workerBrowser.running) {
    process.stdout.write(
      'WorkerBrowser: RUNNING (PID ' + report.workerBrowser.pid + ', ' +
      (report.workerBrowser.browserName || report.workerBrowser.kind || 'browser') +
      ', profile=' + report.workerBrowser.profileDir + ')\n'
    );
  }
  process.stdout.write('ExtensionDir : ' + activeExtDir + '\n');
  if (extensionDefaultsWritten) {
    process.stdout.write('ExtDefaults  : ' + activeExtDefaultsFile + ' (ws://127.0.0.1:' + chosenPort + '/ws)\n');
  }
  if (mcpConfigured.length) {
    process.stdout.write('MCP Updated  :\n' + mcpConfigured.map((x) => '  - ' + x.agent + ': ' + x.path).join('\n') + '\n');
  }
  if (skillInstalled.length) {
    process.stdout.write('Skill Copied :\n' + skillInstalled.map((x) => '  - ' + x).join('\n') + '\n');
  }
  if (cliHints.length) {
    process.stdout.write('CLI Register :\n' + cliHints.map((x) => '  - ' + x).join('\n') + '\n');
  }
  if (report.manualStepRequired) {
    process.stdout.write('\n[Next Step - One-Time Browser Load]\n' + report.manualStepInstruction + '\n');
  } else {
    process.stdout.write('\nAll set! Run `node agent/ask.mjs --probe` to verify page selectors.\n');
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(__filename);
  } catch (_) {
    return path.resolve(process.argv[1]) === __filename;
  }
})();
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write('[setup error] ' + String((err && err.message) || err) + '\n');
    process.exit(1);
  });
}
