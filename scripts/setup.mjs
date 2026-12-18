#!/usr/bin/env node
// Gemini Bridge - One-shot cross-platform setup script for agents and humans.
// Zero dependencies. Safe to re-run (idempotent).
//
// Usage:
//   node scripts/setup.mjs [--agent auto|antigravity|cursor|claude|codex|all|none]
//                          [--prefix @workspace] [--workspace <dir>] [--port 8765]
//                          [--no-start] [--no-write-ext-defaults] [--json]

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const EXT_DEFAULTS_FILE = path.join(EXT_DIR, 'relay-defaults.json');
const RELAY_ENTRY = path.join(ROOT, 'relay', 'server.mjs');
const MCP_ENTRY = path.join(ROOT, 'mcp', 'server.mjs');
const SKILL_SRC = path.join(ROOT, 'SKILL.md');

const DEFAULT_PORT = 8765;
const CANDIDATE_PORTS = [8765, 8767, 8768, 8769, 8770, 18765];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const envPortRaw = process.env.GB_PORT;
  const envPort = envPortRaw !== undefined && String(envPortRaw).trim() !== '' ? Number(envPortRaw) : null;
  const opts = {
    agent: 'auto',
    prefix: process.env.GB_PROMPT_PREFIX || '',
    workspace: process.env.GB_WORKSPACE_DIR ? path.resolve(process.env.GB_WORKSPACE_DIR) : '',
    port: Number.isInteger(envPort) && envPort > 0 ? envPort : DEFAULT_PORT,
    portExplicit: false,
    startRelay: true,
    writeExtDefaults: true,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error('Missing value for ' + a);
      return argv[++i];
    };
    if (a === '--agent') opts.agent = String(next()).trim().toLowerCase();
    else if (a === '--prefix') opts.prefix = String(next()).trim();
    else if (a === '--workspace') opts.workspace = path.resolve(String(next()).trim());
    else if (a === '--port') {
      opts.port = Number(next());
      opts.portExplicit = true;
    } else if (a === '--no-start') opts.startRelay = false;
    else if (a === '--no-write-ext-defaults') opts.writeExtDefaults = false;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write(
        'Gemini Bridge Setup\n\n' +
        'Usage:\n' +
        '  node scripts/setup.mjs [--agent auto|antigravity|cursor|claude|codex|all|none]\n' +
        '                         [--prefix @workspace] [--workspace <dir>] [--port 8765]\n' +
        '                         [--no-start] [--no-write-ext-defaults] [--json]\n'
      );
      process.exit(0);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error('Invalid --port value: ' + opts.port);
  }
  return opts;
}

async function fetchStatus(baseUrl) {
  try {
    const res = await fetch(baseUrl + '/status', { signal: AbortSignal.timeout(1500) });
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

async function resolveRelayPort(opts) {
  const initialBaseUrl = 'http://127.0.0.1:' + opts.port;
  const initialStatus = await fetchStatus(initialBaseUrl);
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
    const candidateStatus = await fetchStatus(candidateBaseUrl);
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

function startRelayDetached({ port, prefix, workspace }) {
  const env = { ...process.env, GB_PORT: String(port) };
  if (prefix) env.GB_PROMPT_PREFIX = prefix;
  if (workspace) env.GB_WORKSPACE_DIR = workspace;
  const child = spawn(process.execPath, [RELAY_ENTRY], {
    cwd: ROOT,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child.pid;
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

function installSkillFile(destPath) {
  if (!fs.existsSync(SKILL_SRC)) return false;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(SKILL_SRC, destPath);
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

  const resolved = await resolveRelayPort(opts);
  const chosenPort = resolved.port;
  const portAutoSelected = resolved.portAutoSelected;
  const baseUrl = 'http://127.0.0.1:' + chosenPort;
  let status = resolved.status;
  let startedPid = null;

  if (!status && opts.startRelay) {
    startedPid = startRelayDetached({ port: chosenPort, prefix: opts.prefix, workspace: opts.workspace });
    for (let i = 0; i < 25; i++) {
      await sleep(200);
      status = await fetchStatus(baseUrl);
      if (status) break;
    }
  }

  let extensionDefaultsWritten = false;
  if (opts.writeExtDefaults) {
    const wsRelayUrl = 'ws://127.0.0.1:' + chosenPort + '/ws';
    fs.mkdirSync(path.dirname(EXT_DEFAULTS_FILE), { recursive: true });
    fs.writeFileSync(EXT_DEFAULTS_FILE, '{ "relayUrl": ' + JSON.stringify(wsRelayUrl) + ' }\n', 'utf8');
    extensionDefaultsWritten = true;
  }

  const home = os.homedir();
  const mcpServerEntry = {
    command: toForwardSlash(process.execPath),
    args: [toForwardSlash(MCP_ENTRY)],
    env: {
      GB_RELAY: baseUrl,
      ...(opts.prefix ? { GB_PROMPT_PREFIX: opts.prefix } : {}),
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
    if (installSkillFile(skillDest)) skillInstalled.push(skillDest);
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
    if (installSkillFile(skillDest)) skillInstalled.push(skillDest);
    cliHints.push(
      'claude mcp add gemini-bridge-worker' +
      (chosenPort !== DEFAULT_PORT ? ' -e GB_RELAY=' + baseUrl : '') +
      (opts.prefix ? ' -e GB_PROMPT_PREFIX=' + opts.prefix : '') +
      ' -- node "' + toForwardSlash(MCP_ENTRY) + '"'
    );
  }

  // 4) Codex CLI hint
  const codexDir = path.join(home, '.codex');
  if (want('codex') && (opts.agent !== 'auto' || fs.existsSync(codexDir))) {
    cliHints.push('codex mcp add gemini-bridge-worker -- node "' + toForwardSlash(MCP_ENTRY) + '"');
  }

  const webUiUrl = baseUrl + '/';
  const report = {
    ok: true,
    nodeVersion: process.versions.node,
    rootDir: ROOT,
    extensionDir: EXT_DIR,
    workspaceDir: opts.workspace || null,
    port: chosenPort,
    portAutoSelected,
    extensionDefaultsWritten,
    relayUrl: baseUrl,
    webUiUrl,
    relayRunning: !!status,
    relayStartedPid: startedPid,
    relayVersion: status ? status.version : null,
    extensionConnected: !!(status && status.extensionConnected),
    extensionVersion: (status && status.extension && status.extension.hello && status.extension.hello.version) || null,
    supportedProviders: (status && status.supportedProviders) || ['gemini', 'chatgpt'],
    mcpConfigured,
    skillInstalled,
    cliHints,
    manualStepRequired: !(status && status.extensionConnected),
    manualStepInstruction: !(status && status.extensionConnected)
      ? 'Open chrome://extensions or edge://extensions, enable Developer mode, click "Load unpacked", select: ' + EXT_DIR + ', then open https://gemini.google.com (or https://chatgpt.com). The extension will connect to ' + baseUrl + ' automatically (no manual port editing needed).'
      : null,
  };

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  process.stdout.write('=== Gemini Bridge Setup ===\n');
  process.stdout.write('Node.js      : v' + report.nodeVersion + '\n');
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
  process.stdout.write('Extension    : ' + (report.extensionConnected ? 'CONNECTED (v' + report.extensionVersion + ')' : 'NOT CONNECTED') + '\n');
  process.stdout.write('ExtensionDir : ' + EXT_DIR + '\n');
  if (extensionDefaultsWritten) {
    process.stdout.write('ExtDefaults  : ' + EXT_DEFAULTS_FILE + ' (ws://127.0.0.1:' + chosenPort + '/ws)\n');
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

main().catch((err) => {
  process.stderr.write('[setup error] ' + String((err && err.message) || err) + '\n');
  process.exit(1);
});
