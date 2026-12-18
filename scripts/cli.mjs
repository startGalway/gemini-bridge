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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const VERSION = '0.5.1';

const PROVIDER_URLS = {
  gemini: 'https://gemini.google.com/app',
  chatgpt: 'https://chatgpt.com/',
  claude: 'https://claude.ai/new',
  deepseek: 'https://chat.deepseek.com/',
  kimi: 'https://www.kimi.com/',
  grok: 'https://grok.com/',
};

const CANONICAL_RELAY_DEFAULTS = '{ "relayUrl": "ws://127.0.0.1:8765/ws" }\n';

const HELP = `Gemini Bridge Unified CLI (v${VERSION})

Usage:
  gemini-bridge setup [...args]
      Run one-shot setup (port discovery, relay start, MCP registration, --daemon, --generate-token)

  gemini-bridge plugin <install|uninstall|status> [...args]
      Install/uninstall Antigravity & Claude Code slash commands (/gb, /gb-gemini, /gb-chatgpt, /gb-research)
      and lightweight gb-worker subagent (--target-home <dir>, --host all|antigravity|claude, --json)

  gemini-bridge daemon <install|uninstall|status> [...args]
      Install/uninstall user-level background relay service (systemd / LaunchAgents / Windows Startup)

  gemini-bridge launch-browser [--provider gemini|chatgpt|claude|deepseek|kimi|grok]
                               [--profile-dir <dir>] [--browser-bin <path>] [--port <port>]
                               [--no-console] [--dry-run] [--json]
      Launch Chrome/Edge/Chromium/Brave with a dedicated profile and --load-extension=<extensionDir>
      (never passes --remote-debugging-port so Google/OpenAI login is never blocked)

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
// Dedicated Browser Profile Launcher (Chrome / Edge / Chromium / Brave)
// ============================================================================

function findExecutableInPath(names) {
  const pathEnv = process.env.PATH || '';
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
  const isWin = process.platform === 'win32';
  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, isWin && !name.endsWith('.exe') ? (name + '.exe') : name);
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) return candidate;
      } catch (_) { /* continue */ }
    }
  }
  return null;
}

function detectBrowserBinary(explicitBin) {
  if (explicitBin) {
    return { binary: explicitBin, found: fs.existsSync(explicitBin) };
  }
  if (process.env.GB_BROWSER_BIN) {
    return { binary: process.env.GB_BROWSER_BIN, found: fs.existsSync(process.env.GB_BROWSER_BIN) };
  }

  const platform = process.platform;
  if (platform === 'darwin') {
    const macCandidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    ];
    for (const c of macCandidates) {
      if (fs.existsSync(c)) return { binary: c, found: true };
    }
    const fromPath = findExecutableInPath(['google-chrome', 'chromium', 'microsoft-edge', 'brave']);
    if (fromPath) return { binary: fromPath, found: true };
    return { binary: macCandidates[0], found: false };
  }

  if (platform === 'win32') {
    const prefixes = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    const suffixes = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'Chromium\\Application\\chrome.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    ];
    for (const pre of prefixes) {
      for (const suf of suffixes) {
        const full = path.join(pre, suf);
        if (fs.existsSync(full)) return { binary: full, found: true };
      }
    }
    const fromPath = findExecutableInPath(['chrome.exe', 'msedge.exe', 'brave.exe']);
    if (fromPath) return { binary: fromPath, found: true };
    return { binary: 'chrome.exe', found: false };
  }

  // Linux / BSD
  const linuxAbs = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/opt/google/chrome/chrome',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/brave-browser',
  ];
  for (const c of linuxAbs) {
    if (fs.existsSync(c)) return { binary: c, found: true };
  }
  const fromPath = findExecutableInPath([
    'google-chrome',
    'google-chrome-stable',
    'microsoft-edge',
    'microsoft-edge-stable',
    'chromium',
    'chromium-browser',
    'brave-browser',
  ]);
  if (fromPath) return { binary: fromPath, found: true };
  return { binary: 'google-chrome', found: false };
}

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

function handleLaunchBrowser(argv) {
  const opts = {
    provider: 'gemini',
    profileDir: '',
    browserBin: '',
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
    if (a === '--provider') opts.provider = String(next()).trim().toLowerCase();
    else if (a === '--profile-dir') opts.profileDir = path.resolve(next());
    else if (a === '--browser-bin') opts.browserBin = next();
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--relay') opts.relay = next();
    else if (a === '--no-console') opts.openConsole = false;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write(
        'Usage: gemini-bridge launch-browser [--provider gemini|chatgpt|claude|deepseek|kimi|grok]\n' +
        '                                    [--profile-dir <dir>] [--browser-bin <path>]\n' +
        '                                    [--port <port>] [--no-console] [--dry-run] [--json]\n'
      );
      return;
    } else {
      throw new Error('Unknown option for launch-browser: ' + a);
    }
  }

  if (!Object.prototype.hasOwnProperty.call(PROVIDER_URLS, opts.provider)) {
    throw new Error(
      'Unsupported --provider: ' + opts.provider + ' (expected ' + Object.keys(PROVIDER_URLS).join(', ') + ')'
    );
  }

  const home = process.env.HOME ? path.resolve(process.env.HOME) : os.homedir();
  const profileDir = opts.profileDir || path.join(home, '.gemini-bridge', 'browser-profile');
  const detected = detectBrowserBinary(opts.browserBin);
  const providerUrl = PROVIDER_URLS[opts.provider];
  const consoleUrl = resolveConsoleBaseUrl(opts) + '/';

  // IMPORTANT: Never pass --remote-debugging-port or --enable-automation so Google/OpenAI login works cleanly.
  const browserArgs = [
    '--user-data-dir=' + profileDir,
    '--load-extension=' + EXT_DIR,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (opts.openConsole) browserArgs.push(consoleUrl);
  browserArgs.push(providerUrl);

  if (opts.dryRun) {
    const report = {
      ok: true,
      dryRun: true,
      browserFound: detected.found,
      binary: detected.binary,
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
      'Could not find Chrome, Edge, Chromium, or Brave binary. Pass --browser-bin <path> or set GB_BROWSER_BIN.'
    );
  }

  fs.mkdirSync(profileDir, { recursive: true });
  const child = spawn(detected.binary, browserArgs, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();

  const report = {
    ok: true,
    dryRun: false,
    pid: child.pid || null,
    binary: detected.binary,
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
    process.stdout.write(
      'Launched ' + detected.binary + ' (PID ' + report.pid + ')\n' +
      '  Profile   : ' + profileDir + '\n' +
      '  Extension : ' + EXT_DIR + '\n' +
      '  Provider  : ' + providerUrl + '\n'
    );
  }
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
    handleLaunchBrowser(rest);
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
