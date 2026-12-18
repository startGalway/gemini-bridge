#!/usr/bin/env node
// Gemini Bridge - Unified Zero-Dependency CLI (`npx gemini-bridge ...`).
// Routes setup, plugin, daemon, launch-browser, pack-extension, and worker/ask commands.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  PROVIDER_URLS,
  SUPPORTED_BROWSER_PREFERENCES,
  resolveWorkerBrowser,
  resolveWorkerBrowserProfileDir,
  buildWorkerBrowserArgs,
  createBrowserManager,
} from '../relay/browser.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const VERSION = '0.5.1';

const CANONICAL_RELAY_DEFAULTS = '{ "relayUrl": "ws://127.0.0.1:8765/ws" }\n';

const HELP = `Gemini Bridge Unified CLI (v${VERSION})

Usage:
  gemini-bridge setup [...args]
      Run one-shot setup (port discovery, relay start, MCP registration, --daemon, --max-concurrency, --launch-browser, --keepalive-browser)

  gemini-bridge browser <start|stop|status> [--browser auto|edge|chrome|chromium|brave]
                                            [--minimized|--visible] [--keepalive|--no-keepalive]
                                            [--provider gemini,chatgpt] [--profile-dir <dir>]
                                            [--browser-bin <path>] [--dry-run] [--json]
      Manage the Dedicated Worker Browser via the live relay /worker-browser/* API (with direct fallback)

  gemini-bridge plugin <install|uninstall|status> [...args]
      Install/uninstall Antigravity & Claude Code slash commands (/gb, /gb-gemini, /gb-chatgpt, /gb-research)
      and lightweight gb-worker subagent (--target-home <dir>, --host all|antigravity|claude, --json)

  gemini-bridge daemon <install|uninstall|status> [...args]
      Install/uninstall user-level background relay service (systemd / LaunchAgents / Windows Startup)

  gemini-bridge launch-browser [--browser auto|edge|chrome|chromium|brave]
                               [--provider gemini|chatgpt|claude|deepseek|kimi|grok]
                               [--minimized] [--profile-dir <dir>] [--browser-bin <path>] [--port <port>]
                               [--no-console] [--dry-run] [--json]
      Launch Edge/Chromium/Brave/Chrome with a dedicated profile, anti-throttling flags, and --load-extension
      (never passes --remote-debugging-port, --enable-automation, or --headless)

  gemini-bridge pack-extension [--out <zipPath>] [--json]
      Build a clean Chrome/Edge extension .zip archive (forcing embedded relay-defaults.json to 8765)

  gemini-bridge status | probe | workers | worktrees | ask [...args]
      Query relay status, probe browser selectors, list workers/worktrees, or dispatch tasks

  gemini-bridge start | mcp
      Start the local HTTP/WebSocket relay or stdio MCP server directly
`;

// ============================================================================
// Pure Zero-Dependency CRC32 + Deflate ZIP Builder
// ============================================================================

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(dateObj) {
  const d = dateObj instanceof Date && !Number.isNaN(dateObj.getTime()) ? dateObj : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function collectExtensionFiles(dir, prefix = '') {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const ent of entries) {
    if (ent.name === '.DS_Store' || ent.name === 'Thumbs.db' || ent.name.endsWith('.zip')) continue;
    const abs = path.join(dir, ent.name);
    const rel = prefix ? (prefix + '/' + ent.name) : ent.name;
    if (ent.isDirectory()) {
      results.push(...collectExtensionFiles(abs, rel));
    } else if (ent.isFile()) {
      const stat = fs.statSync(abs);
      results.push({ relPath: rel, absPath: abs, mtime: stat.mtime });
    }
  }
  return results;
}

function buildZipBuffer(fileEntries) {
  const localChunks = [];
  const centralChunks = [];
  let localOffset = 0;

  for (const item of fileEntries) {
    const nameBuf = Buffer.from(item.relPath, 'utf8');
    const rawBuf = item.contentBuf;
    const compressedBuf = zlib.deflateRawSync(rawBuf, { level: 9 });
    const crc = crc32(rawBuf);
    const { dosTime, dosDate } = toDosDateTime(item.mtime);

    // Local file header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    lfh.writeUInt16LE(20, 4);         // version needed (2.0)
    lfh.writeUInt16LE(0x0800, 6);     // UTF-8 filename bit
    lfh.writeUInt16LE(8, 8);          // compression method: 8 (deflate)
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressedBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);         // extra field length

    localChunks.push(lfh, nameBuf, compressedBuf);

    // Central directory header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    cdh.writeUInt16LE(0x0314, 4);     // version made by: Unix (3), 2.0 (20)
    cdh.writeUInt16LE(20, 6);         // version needed (2.0)
    cdh.writeUInt16LE(0x0800, 8);     // UTF-8 filename bit
    cdh.writeUInt16LE(8, 10);         // compression method: 8 (deflate)
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressedBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);         // extra len
    cdh.writeUInt16LE(0, 32);         // comment len
    cdh.writeUInt16LE(0, 34);         // disk start
    cdh.writeUInt16LE(0, 36);         // internal attrs
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs (-rw-r--r--)
    cdh.writeUInt32LE(localOffset, 42);

    centralChunks.push(cdh, nameBuf);
    localOffset += 30 + nameBuf.length + compressedBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(fileEntries.length, 8);
  eocd.writeUInt16LE(fileEntries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

function handlePackExtension(argv) {
  let outPath = '';
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error('Missing value for ' + a);
      return argv[++i];
    };
    if (a === '--out' || a === '-o') outPath = path.resolve(next());
    else if (a === '--json') json = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write('Usage: gemini-bridge pack-extension [--out <zipPath>] [--json]\n');
      return;
    } else {
      throw new Error('Unknown option for pack-extension: ' + a);
    }
  }

  if (!fs.existsSync(EXT_DIR)) {
    throw new Error('Extension directory not found at ' + EXT_DIR);
  }

  let extVersion = VERSION;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
    if (manifest && manifest.version) extVersion = String(manifest.version);
  } catch (_) { /* ignore */ }

  const finalOut = outPath || path.resolve(process.cwd(), 'gemini-bridge-extension-v' + extVersion + '.zip');
  const discovered = collectExtensionFiles(EXT_DIR);
  discovered.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const zipInputs = [];
  let sawRelayDefaults = false;
  for (const item of discovered) {
    if (item.relPath === 'relay-defaults.json') {
      sawRelayDefaults = true;
      // Always force canonical port-8765 relay-defaults.json inside the zip without touching disk.
      zipInputs.push({
        relPath: 'relay-defaults.json',
        contentBuf: Buffer.from(CANONICAL_RELAY_DEFAULTS, 'utf8'),
        mtime: item.mtime,
      });
    } else {
      zipInputs.push({
        relPath: item.relPath,
        contentBuf: fs.readFileSync(item.absPath),
        mtime: item.mtime,
      });
    }
  }
  if (!sawRelayDefaults) {
    zipInputs.push({
      relPath: 'relay-defaults.json',
      contentBuf: Buffer.from(CANONICAL_RELAY_DEFAULTS, 'utf8'),
      mtime: new Date(),
    });
    zipInputs.sort((a, b) => a.relPath.localeCompare(b.relPath));
  }

  const zipBuf = buildZipBuffer(zipInputs);
  fs.mkdirSync(path.dirname(finalOut), { recursive: true });
  fs.writeFileSync(finalOut, zipBuf);

  const report = {
    ok: true,
    outPath: finalOut,
    sizeBytes: zipBuf.length,
    fileCount: zipInputs.length,
    files: zipInputs.map((x) => x.relPath),
    relayDefaultsForced: true,
  };

  if (json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(
      'Packed extension (' + report.fileCount + ' files, ' + report.sizeBytes + ' bytes) -> ' + report.outPath + '\n'
    );
  }
}

// ============================================================================
// Dedicated Worker Browser Launcher & Live Relay Browser Supervisor CLI
// ============================================================================

function resolveConsoleBaseUrl(opts) {
  if (opts.relay) return String(opts.relay).replace(/\/+$/, '');
  if (opts.port) return 'http://127.0.0.1:' + opts.port;
  if (process.env.GB_RELAY) return String(process.env.GB_RELAY).replace(/\/+$/, '');
  if (process.env.GB_PORT) return 'http://127.0.0.1:' + process.env.GB_PORT;
  try {
    const defaultsFile = path.join(EXT_DIR, 'relay-defaults.json');
    if (fs.existsSync(defaultsFile)) {
      const parsed = JSON.parse(fs.readFileSync(defaultsFile, 'utf8'));
      if (parsed && typeof parsed.relayUrl === 'string') {
        const u = new URL(parsed.relayUrl);
        return 'http://127.0.0.1:' + (u.port || '8765');
      }
    }
  } catch (_) { /* ignore */ }
  return 'http://127.0.0.1:8765';
}

function resolveRelayAuthToken(explicitToken = '') {
  if (explicitToken) return explicitToken;
  if (process.env.GB_TOKEN && String(process.env.GB_TOKEN).trim()) {
    return String(process.env.GB_TOKEN).trim();
  }
  try {
    const defaultsFile = path.join(EXT_DIR, 'relay-defaults.json');
    if (fs.existsSync(defaultsFile)) {
      const parsed = JSON.parse(fs.readFileSync(defaultsFile, 'utf8'));
      if (parsed && typeof parsed.relayToken === 'string' && parsed.relayToken.trim()) {
        return parsed.relayToken.trim();
      }
    }
  } catch (_) { /* ignore */ }
  return '';
}

async function handleLaunchBrowser(argv) {
  const opts = {
    browser: 'auto',
    provider: 'gemini',
    profileDir: '',
    browserBin: '',
    minimized: false,
    port: null,
    relay: '',
    openConsole: true,
    dryRun: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error('Missing value for ' + a);
      return argv[++i];
    };
    if (a === '--browser') opts.browser = String(next()).trim().toLowerCase();
    else if (a === '--provider') opts.provider = String(next()).trim().toLowerCase();
    else if (a === '--profile-dir') opts.profileDir = path.resolve(next());
    else if (a === '--browser-bin') opts.browserBin = next();
    else if (a === '--minimized') opts.minimized = true;
    else if (a === '--no-minimized' || a === '--visible') opts.minimized = false;
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--relay') opts.relay = next();
    else if (a === '--no-console') opts.openConsole = false;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write(
        'Usage: gemini-bridge launch-browser [--browser auto|edge|chrome|chromium|brave]\n' +
        '                                    [--provider gemini|chatgpt|claude|deepseek|kimi|grok]\n' +
        '                                    [--minimized] [--profile-dir <dir>] [--browser-bin <path>]\n' +
        '                                    [--port <port>] [--no-console] [--dry-run] [--json]\n'
      );
      return;
    } else {
      throw new Error('Unknown option for launch-browser: ' + a);
    }
  }

  if (!SUPPORTED_BROWSER_PREFERENCES.includes(opts.browser)) {
    throw new Error(
      'Unsupported --browser: ' + opts.browser + ' (expected ' + SUPPORTED_BROWSER_PREFERENCES.join(', ') + ')'
    );
  }
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_URLS, opts.provider)) {
    throw new Error(
      'Unsupported --provider: ' + opts.provider + ' (expected ' + Object.keys(PROVIDER_URLS).join(', ') + ')'
    );
  }

  const profileDir = resolveWorkerBrowserProfileDir(opts.profileDir);
  const detected = resolveWorkerBrowser(opts.browser, opts.browserBin);
  const providerUrl = PROVIDER_URLS[opts.provider];
  const baseUrl = resolveConsoleBaseUrl(opts);
  const consoleUrl = baseUrl + '/?workerBrowser=1';

  const startupUrls = [];
  if (opts.openConsole) startupUrls.push(consoleUrl);
  startupUrls.push(providerUrl);

  const browserArgs = buildWorkerBrowserArgs({
    profileDir,
    extensionDir: EXT_DIR,
    minimized: opts.minimized,
    startupUrls,
  });

  if (opts.dryRun) {
    const report = {
      ok: true,
      dryRun: true,
      browserFound: detected.found,
      binary: detected.binary,
      kind: detected.kind,
      browser: opts.browser,
      minimized: opts.minimized,
      profileDir,
      extensionDir: EXT_DIR,
      provider: opts.provider,
      providerUrl,
      consoleUrl: opts.openConsole ? consoleUrl : null,
      args: browserArgs,
    };
    if (opts.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      process.stdout.write('Dry-run browser launch:\n  ' + detected.binary + ' ' + browserArgs.join(' ') + '\n');
    }
    return;
  }

  if (!detected.found) {
    throw new Error(
      'Could not find Edge, Chromium, Brave, or Chrome binary. Pass --browser-bin <path> or set GB_BROWSER_BIN.'
    );
  }

  let parsedPort = opts.port || 8765;
  try {
    const u = new URL(baseUrl);
    if (u.port) parsedPort = Number(u.port) || parsedPort;
  } catch (_) { /* ignore */ }

  const mgr = createBrowserManager({
    extensionDir: EXT_DIR,
    port: parsedPort,
  });
  const started = await mgr.start({
    preferred: opts.browser,
    binary: opts.browserBin,
    profileDir,
    minimized: opts.minimized,
    openConsole: opts.openConsole,
    consoleUrl,
    openProviders: [opts.provider],
  });
  if (!started.ok) {
    throw new Error((started.error && started.error.message) || 'Failed to launch Worker Browser');
  }

  const report = {
    ok: true,
    dryRun: false,
    alreadyRunning: !!started.alreadyRunning,
    pid: started.pid || null,
    binary: started.binary || detected.binary,
    kind: started.kind || detected.kind,
    browser: opts.browser,
    minimized: opts.minimized,
    profileDir,
    extensionDir: EXT_DIR,
    provider: opts.provider,
    providerUrl,
    consoleUrl: opts.openConsole ? consoleUrl : null,
    args: started.args || browserArgs,
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(
      (report.alreadyRunning ? 'Worker Browser already running: ' : 'Launched ') +
      report.binary + ' (PID ' + report.pid + ', kind=' + report.kind + ')\n' +
      '  Profile   : ' + profileDir + '\n' +
      '  Extension : ' + EXT_DIR + '\n' +
      '  Minimized : ' + report.minimized + '\n' +
      '  Provider  : ' + providerUrl + '\n'
    );
  }
}

async function callRelayBrowserApi(baseUrl, token, method, routePath, bodyObj = null) {
  const headers = {};
  if (token) headers['x-bridge-token'] = token;
  if (method !== 'GET') headers['content-type'] = 'application/json';
  const res = await fetch(baseUrl + routePath, {
    method,
    headers,
    ...(method !== 'GET' ? { body: JSON.stringify(bodyObj || {}) } : {}),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { /* ignore */ }
  return { status: res.status, ok: res.ok, json };
}

async function handleBrowserCommand(argv) {
  let action = 'status';
  let idx = 0;
  if (argv.length > 0 && !argv[0].startsWith('-')) {
    action = argv[0].trim().toLowerCase();
    idx = 1;
  }
  if (action === '-h' || action === '--help' || action === 'help') {
    process.stdout.write(
      'Usage: gemini-bridge browser <start|stop|status> [--browser auto|edge|chrome|chromium|brave]\n' +
      '                                                 [--minimized|--visible] [--keepalive|--no-keepalive]\n' +
      '                                                 [--provider gemini,chatgpt] [--profile-dir <dir>]\n' +
      '                                                 [--browser-bin <path>] [--relay <url>] [--port <port>]\n' +
      '                                                 [--token <tok>] [--direct] [--dry-run] [--json]\n'
    );
    return;
  }
  if (!['start', 'stop', 'status'].includes(action)) {
    throw new Error('Unknown browser subcommand: ' + action + ' (expected start, stop, or status)');
  }

  const opts = {
    browser: undefined,
    browserBin: '',
    profileDir: '',
    providers: undefined,
    minimized: undefined,
    keepAlive: undefined,
    openConsole: undefined,
    disableKeepAlive: true,
    dryRun: false,
    direct: false,
    port: null,
    relay: '',
    token: '',
    json: false,
  };

  for (let i = idx; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error('Missing value for ' + a);
      return argv[++i];
    };
    if (a === '--browser') opts.browser = String(next()).trim().toLowerCase();
    else if (a === '--browser-bin') opts.browserBin = next();
    else if (a === '--profile-dir') opts.profileDir = path.resolve(next());
    else if (a === '--provider' || a === '--open-providers') {
      opts.providers = String(next()).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a === '--minimized') opts.minimized = true;
    else if (a === '--visible' || a === '--no-minimized') opts.minimized = false;
    else if (a === '--keepalive') opts.keepAlive = true;
    else if (a === '--no-keepalive') { opts.keepAlive = false; opts.disableKeepAlive = true; }
    else if (a === '--keep-watchdog') opts.disableKeepAlive = false;
    else if (a === '--open-console') opts.openConsole = true;
    else if (a === '--no-console') opts.openConsole = false;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--direct') opts.direct = true;
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--relay') opts.relay = next();
    else if (a === '--token') opts.token = String(next()).trim();
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') {
      await handleBrowserCommand(['--help']);
      return;
    } else {
      throw new Error('Unknown option for browser ' + action + ': ' + a);
    }
  }

  if (opts.browser !== undefined && !SUPPORTED_BROWSER_PREFERENCES.includes(opts.browser)) {
    throw new Error('Unsupported --browser: ' + opts.browser + ' (expected ' + SUPPORTED_BROWSER_PREFERENCES.join(', ') + ')');
  }

  const baseUrl = resolveConsoleBaseUrl(opts);
  const token = resolveRelayAuthToken(opts.token);
  let parsedPort = opts.port || 8765;
  try {
    const u = new URL(baseUrl);
    if (u.port) parsedPort = Number(u.port) || parsedPort;
  } catch (_) { /* ignore */ }

  let data = null;
  let source = 'relay';

  if (!opts.direct) {
    try {
      if (action === 'status') {
        const resp = await callRelayBrowserApi(baseUrl, token, 'GET', '/worker-browser/status');
        if (resp.json && resp.json.ok) {
          data = resp.json.data || resp.json;
        } else if (resp.status === 401 || resp.status === 403) {
          throw new Error((resp.json && resp.json.error && resp.json.error.message) || ('Relay HTTP ' + resp.status));
        }
      } else if (action === 'start') {
        const payload = {
          ...(opts.browser !== undefined ? { browser: opts.browser } : {}),
          ...(opts.browserBin ? { binary: opts.browserBin } : {}),
          ...(opts.profileDir ? { profileDir: opts.profileDir } : {}),
          ...(opts.minimized !== undefined ? { minimized: opts.minimized } : {}),
          ...(opts.keepAlive !== undefined ? { keepAlive: opts.keepAlive } : {}),
          ...(opts.providers !== undefined ? { openProviders: opts.providers } : {}),
          ...(opts.openConsole !== undefined ? { openConsole: opts.openConsole } : {}),
          ...(opts.dryRun ? { dryRun: true } : {}),
        };
        const resp = await callRelayBrowserApi(baseUrl, token, 'POST', '/worker-browser/start', payload);
        if (resp.json && resp.json.ok) {
          data = resp.json.data || resp.json;
        } else if (resp.json && resp.json.error) {
          throw new Error(resp.json.error.message || ('Relay HTTP ' + resp.status));
        }
      } else if (action === 'stop') {
        const resp = await callRelayBrowserApi(baseUrl, token, 'POST', '/worker-browser/stop', {
          disableKeepAlive: opts.disableKeepAlive,
        });
        if (resp.json && resp.json.ok) {
          data = resp.json.data || resp.json;
        } else if (resp.json && resp.json.error) {
          throw new Error(resp.json.error.message || ('Relay HTTP ' + resp.status));
        }
      }
    } catch (e) {
      const code = (e && e.cause && e.cause.code) || (e && e.code) || '';
      const msg = String((e && e.message) || e);
      const isConnErr = code === 'ECONNREFUSED' || /fetch failed|ECONNREFUSED|ETIMEDOUT|TimeoutError/i.test(msg);
      if (!isConnErr) throw e;
    }
  }

  if (!data) {
    source = 'direct';
    const mgr = createBrowserManager({
      extensionDir: EXT_DIR,
      port: parsedPort,
      getSettings: () => ({
        workerBrowserPreferred: opts.browser || 'auto',
        workerBrowserMinimized: opts.minimized !== undefined ? opts.minimized : true,
        workerBrowserKeepAlive: Boolean(opts.keepAlive),
        workerBrowserProfileDir: opts.profileDir || '',
      }),
    });
    if (action === 'status') {
      data = mgr.getStatus();
    } else if (action === 'start') {
      const res = await mgr.start({
        preferred: opts.browser || 'auto',
        binary: opts.browserBin,
        profileDir: opts.profileDir,
        minimized: opts.minimized !== undefined ? opts.minimized : true,
        keepAlive: Boolean(opts.keepAlive),
        openProviders: opts.providers,
        openConsole: opts.openConsole,
        dryRun: opts.dryRun,
      });
      if (!res.ok) {
        throw new Error((res.error && res.error.message) || 'Failed to start Worker Browser');
      }
      data = res;
    } else if (action === 'stop') {
      data = await mgr.stop({ disableKeepAlive: opts.disableKeepAlive });
    }
  }

  const out = { ok: true, action, source, relayUrl: baseUrl, ...data };
  if (opts.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return;
  }

  if (opts.dryRun && Array.isArray(out.args)) {
    process.stdout.write('Dry-run Worker Browser (' + (out.kind || 'auto') + '):\n  ' + out.binary + ' ' + out.args.join(' ') + '\n');
    return;
  }

  process.stdout.write(
    `Worker Browser [${action.toUpperCase()} via ${source}]\n` +
    `  State     : ${out.running ? `RUNNING (PID ${out.pid})` : 'STOPPED'}\n` +
    `  Browser   : ${out.browserName || out.kind || 'auto'} (${out.binary || 'not found'})\n` +
    `  Profile   : ${out.profileDir}\n` +
    `  Minimized : ${Boolean(out.minimized)} | KeepAlive: ${Boolean(out.keepAlive)}\n`
  );
}

// ============================================================================
// Subprocess Forwarding Helper
// ============================================================================

function execNodeScript(relScript, args) {
  const scriptPath = path.join(ROOT, relScript);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: 'inherit',
      env: process.env,
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      process.exitCode = typeof code === 'number' ? code : 0;
      resolve();
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
    process.stdout.write(HELP);
    return;
  }

  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
    process.stdout.write(VERSION + '\n');
    return;
  }

  if (cmd === 'setup') {
    await execNodeScript(path.join('scripts', 'setup.mjs'), rest);
    return;
  }

  if (cmd === 'plugin') {
    await execNodeScript(path.join('scripts', 'plugin-install.mjs'), rest);
    return;
  }

  if (cmd === 'daemon') {
    await execNodeScript(path.join('scripts', 'daemon.mjs'), rest);
    return;
  }

  if (cmd === 'launch-browser') {
    await handleLaunchBrowser(rest);
    return;
  }

  if (cmd === 'browser') {
    await handleBrowserCommand(rest);
    return;
  }

  if (cmd === 'pack-extension') {
    handlePackExtension(rest);
    return;
  }

  if (cmd === 'status') {
    await execNodeScript(path.join('agent', 'ask.mjs'), ['--status', ...rest]);
    return;
  }

  if (cmd === 'probe') {
    await execNodeScript(path.join('agent', 'ask.mjs'), ['--probe', ...rest]);
    return;
  }

  if (cmd === 'workers') {
    await execNodeScript(path.join('agent', 'ask.mjs'), ['--workers', ...rest]);
    return;
  }

  if (cmd === 'worktrees') {
    await execNodeScript(path.join('agent', 'ask.mjs'), ['--worktrees', ...rest]);
    return;
  }

  if (cmd === 'ask') {
    await execNodeScript(path.join('agent', 'ask.mjs'), rest);
    return;
  }

  if (cmd === 'start') {
    await execNodeScript(path.join('relay', 'server.mjs'), rest);
    return;
  }

  if (cmd === 'mcp') {
    await execNodeScript(path.join('mcp', 'server.mjs'), rest);
    return;
  }

  process.stderr.write('Unknown subcommand: ' + cmd + '\n\n' + HELP);
  process.exitCode = 2;
}

main().catch((err) => {
  process.stderr.write('[gemini-bridge error] ' + String((err && err.message) || err) + '\n');
  process.exit(1);
});
