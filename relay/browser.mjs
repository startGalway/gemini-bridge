// Zero-dependency Dedicated Managed Worker Browser supervisor & auto-keepalive watchdog.
// Launches Chrome / Edge / Chromium / Brave with an isolated profile (--user-data-dir)
// and unpacked extension (--load-extension) plus anti-background-throttling flags.
//
// SECURITY & ANTI-BOT INVARIANT:
// NEVER pass --remote-debugging-port, --enable-automation, or --headless so Google,
// Cloudflare, OpenAI, and Anthropic sessions work natively without automation fingerprints.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const DEFAULT_EXTENSION_DIR = path.join(ROOT, 'extension');

export const SUPPORTED_BROWSER_PREFERENCES = ['auto', 'edge', 'chrome', 'chromium', 'brave'];

export const PROVIDER_URLS = {
  gemini: 'https://gemini.google.com/app',
  chatgpt: 'https://chatgpt.com/',
  claude: 'https://claude.ai/new',
  deepseek: 'https://chat.deepseek.com/',
  kimi: 'https://www.kimi.com/',
  grok: 'https://grok.com/',
};

const FORBIDDEN_FLAG_PREFIXES = [
  '--remote-debugging-port',
  '--remote-debugging-pipe',
  '--enable-automation',
  '--headless',
];

const BROWSER_DISPLAY_NAMES = {
  edge: 'Microsoft Edge',
  chromium: 'Chromium',
  brave: 'Brave',
  chrome: 'Google Chrome',
};

function resolveHomeDir() {
  if (process.env.GB_TARGET_HOME && String(process.env.GB_TARGET_HOME).trim()) {
    return path.resolve(String(process.env.GB_TARGET_HOME).trim());
  }
  if (process.env.HOME && String(process.env.HOME).trim()) {
    return path.resolve(String(process.env.HOME).trim());
  }
  if (process.env.USERPROFILE && String(process.env.USERPROFILE).trim()) {
    return path.resolve(String(process.env.USERPROFILE).trim());
  }
  return os.homedir();
}

export function resolveWorkerBrowserProfileDir(explicitDir = '') {
  if (typeof explicitDir === 'string' && explicitDir.trim()) {
    return path.resolve(explicitDir.trim());
  }
  if (process.env.GB_BROWSER_PROFILE_DIR && String(process.env.GB_BROWSER_PROFILE_DIR).trim()) {
    return path.resolve(String(process.env.GB_BROWSER_PROFILE_DIR).trim());
  }
  return path.join(resolveHomeDir(), '.gemini-bridge', 'browser-profile');
}

export function isProfileInitialized(profileDir) {
  if (!profileDir || typeof profileDir !== 'string') return false;
  try {
    return (
      fs.existsSync(path.join(profileDir, 'Default')) ||
      fs.existsSync(path.join(profileDir, 'Local State')) ||
      fs.existsSync(path.join(profileDir, 'First Run'))
    );
  } catch (_) {
    return false;
  }
}

function isRegularFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const st = fs.statSync(filePath);
    return st.isFile();
  } catch (_) {
    return false;
  }
}

function findExecutableInPath(names) {
  const pathEnv = process.env.PATH || '';
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
  const isWin = process.platform === 'win32';
  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, isWin && !name.toLowerCase().endsWith('.exe') ? `${name}.exe` : name);
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

export function inferBrowserKind(binaryPath) {
  const lower = String(binaryPath || '').toLowerCase();
  if (lower.includes('msedge') || lower.includes('microsoft-edge') || lower.includes('microsoft edge') || /\bedge\b/.test(lower)) {
    return 'edge';
  }
  if (lower.includes('brave')) {
    return 'brave';
  }
  if (lower.includes('chromium')) {
    return 'chromium';
  }
  return 'chrome';
}

function defaultPlaceholderBinary(kind) {
  const platform = process.platform;
  if (platform === 'darwin') {
    if (kind === 'edge') return '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
    if (kind === 'chromium') return '/Applications/Chromium.app/Contents/MacOS/Chromium';
    if (kind === 'brave') return '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  }
  if (platform === 'win32') {
    if (kind === 'edge') return 'msedge.exe';
    if (kind === 'brave') return 'brave.exe';
    return 'chrome.exe';
  }
  if (kind === 'edge') return 'microsoft-edge';
  if (kind === 'chromium') return 'chromium';
  if (kind === 'brave') return 'brave-browser';
  return 'google-chrome';
}

/**
 * Detects installed browsers across Linux, macOS, and Windows.
 * Ordered Edge -> Chromium -> Brave -> Chrome so 'auto' prefers engines that
 * reliably honor --load-extension across all desktop OSes.
 */
export function detectAvailableBrowsers() {
  const platform = process.platform;
  const home = resolveHomeDir();
  const specs = [];

  if (platform === 'darwin') {
    specs.push(
      {
        kind: 'edge',
        abs: [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          path.join(home, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
        ],
        pathNames: ['microsoft-edge', 'microsoft-edge-stable'],
      },
      {
        kind: 'chromium',
        abs: [
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          path.join(home, 'Applications/Chromium.app/Contents/MacOS/Chromium'),
        ],
        pathNames: ['chromium'],
      },
      {
        kind: 'brave',
        abs: [
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          path.join(home, 'Applications/Brave Browser.app/Contents/MacOS/Brave Browser'),
        ],
        pathNames: ['brave-browser', 'brave'],
      },
      {
        kind: 'chrome',
        abs: [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        ],
        pathNames: ['google-chrome', 'google-chrome-stable'],
      },
    );
  } else if (platform === 'win32') {
    const prefixes = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    const expandWin = (rel) => prefixes.map((pre) => path.join(pre, rel));
    specs.push(
      {
        kind: 'edge',
        abs: expandWin('Microsoft\\Edge\\Application\\msedge.exe'),
        pathNames: ['msedge.exe', 'msedge'],
      },
      {
        kind: 'chromium',
        abs: expandWin('Chromium\\Application\\chrome.exe'),
        pathNames: ['chromium.exe'],
      },
      {
        kind: 'brave',
        abs: expandWin('BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
        pathNames: ['brave.exe'],
      },
      {
        kind: 'chrome',
        abs: expandWin('Google\\Chrome\\Application\\chrome.exe'),
        pathNames: ['chrome.exe'],
      },
    );
  } else {
    // Linux / BSD
    specs.push(
      {
        kind: 'edge',
        abs: [
          '/usr/bin/microsoft-edge',
          '/usr/bin/microsoft-edge-stable',
          '/opt/microsoft/msedge/msedge',
          '/usr/bin/microsoft-edge-beta',
          '/usr/bin/microsoft-edge-dev',
        ],
        pathNames: ['microsoft-edge', 'microsoft-edge-stable', 'microsoft-edge-beta', 'microsoft-edge-dev'],
      },
      {
        kind: 'chromium',
        abs: [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
          '/var/lib/flatpak/exports/bin/org.chromium.Chromium',
        ],
        pathNames: ['chromium', 'chromium-browser'],
      },
      {
        kind: 'brave',
        abs: [
          '/usr/bin/brave-browser',
          '/usr/bin/brave-browser-stable',
          '/opt/brave.com/brave/brave-browser',
          '/snap/bin/brave',
        ],
        pathNames: ['brave-browser', 'brave-browser-stable', 'brave'],
      },
      {
        kind: 'chrome',
        abs: [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/opt/google/chrome/chrome',
          '/usr/bin/google-chrome-beta',
        ],
        pathNames: ['google-chrome', 'google-chrome-stable'],
      },
    );
  }

  const found = [];
  for (const spec of specs) {
    let resolvedBin = null;
    for (const candidate of spec.abs) {
      if (isRegularFile(candidate)) {
        resolvedBin = candidate;
        break;
      }
    }
    if (!resolvedBin && spec.pathNames.length > 0) {
      resolvedBin = findExecutableInPath(spec.pathNames);
    }
    if (resolvedBin) {
      found.push({
        kind: spec.kind,
        name: BROWSER_DISPLAY_NAMES[spec.kind] || spec.kind,
        binary: resolvedBin,
      });
    }
  }
  return found;
}

/**
 * Resolves the target Worker Browser binary for a preference ('auto' | 'edge' | 'chrome' | 'chromium' | 'brave' | explicit path).
 */
export function resolveWorkerBrowser(preferred = 'auto', explicitBinary = '') {
  const availableBrowsers = detectAvailableBrowsers();

  const cleanExplicit = typeof explicitBinary === 'string' ? explicitBinary.trim() : '';
  if (cleanExplicit) {
    const kind = inferBrowserKind(cleanExplicit);
    return {
      binary: cleanExplicit,
      kind,
      name: BROWSER_DISPLAY_NAMES[kind] || kind,
      found: isRegularFile(cleanExplicit) || Boolean(findExecutableInPath([cleanExplicit])),
      availableBrowsers,
    };
  }

  const rawPref = typeof preferred === 'string' && preferred.trim() ? preferred.trim() : 'auto';
  const normPref = rawPref.toLowerCase();

  const envBin = process.env.GB_BROWSER_BIN ? String(process.env.GB_BROWSER_BIN).trim() : '';
  if (envBin && (normPref === 'auto' || !SUPPORTED_BROWSER_PREFERENCES.includes(normPref))) {
    const kind = inferBrowserKind(envBin);
    return {
      binary: envBin,
      kind,
      name: BROWSER_DISPLAY_NAMES[kind] || kind,
      found: isRegularFile(envBin) || Boolean(findExecutableInPath([envBin])),
      availableBrowsers,
    };
  }

  if (!SUPPORTED_BROWSER_PREFERENCES.includes(normPref)) {
    const kind = inferBrowserKind(rawPref);
    const fromPath = !isRegularFile(rawPref) ? findExecutableInPath([rawPref]) : null;
    return {
      binary: fromPath || rawPref,
      kind,
      name: BROWSER_DISPLAY_NAMES[kind] || kind,
      found: isRegularFile(rawPref) || Boolean(fromPath),
      availableBrowsers,
    };
  }

  if (normPref === 'auto') {
    if (availableBrowsers.length > 0) {
      const top = availableBrowsers[0];
      return {
        binary: top.binary,
        kind: top.kind,
        name: top.name,
        found: true,
        availableBrowsers,
      };
    }
    return {
      binary: defaultPlaceholderBinary('edge'),
      kind: 'edge',
      name: BROWSER_DISPLAY_NAMES.edge,
      found: false,
      availableBrowsers,
    };
  }

  const match = availableBrowsers.find((b) => b.kind === normPref);
  if (match) {
    return {
      binary: match.binary,
      kind: match.kind,
      name: match.name,
      found: true,
      availableBrowsers,
    };
  }

  return {
    binary: defaultPlaceholderBinary(normPref),
    kind: normPref,
    name: BROWSER_DISPLAY_NAMES[normPref] || normPref,
    found: false,
    availableBrowsers,
  };
}

function isForbiddenArg(arg) {
  const lower = String(arg || '').trim().toLowerCase();
  return FORBIDDEN_FLAG_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}=`));
}

/**
 * Builds safe Chromium/Edge launch arguments for the Dedicated Worker Browser.
 * Strictly forbids --remote-debugging-port, --enable-automation, and --headless.
 */
export function buildWorkerBrowserArgs({
  profileDir,
  extensionDir = DEFAULT_EXTENSION_DIR,
  minimized = true,
  startupUrls = [],
} = {}) {
  const resolvedProfile = resolveWorkerBrowserProfileDir(profileDir);
  const resolvedExt = extensionDir ? path.resolve(extensionDir) : DEFAULT_EXTENSION_DIR;

  const args = [
    `--user-data-dir=${resolvedProfile}`,
    `--load-extension=${resolvedExt}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];

  if (minimized === true) {
    args.push('--start-minimized');
  }

  if (Array.isArray(startupUrls)) {
    const seen = new Set();
    for (const rawUrl of startupUrls) {
      const u = typeof rawUrl === 'string' ? rawUrl.trim() : '';
      if (!u || isForbiddenArg(u) || seen.has(u)) continue;
      seen.add(u);
      args.push(u);
    }
  }

  return args.filter((a) => !isForbiddenArg(a));
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

function pidFilePath(profileDir) {
  return path.join(profileDir, 'worker-browser.pid');
}

function readPidRecord(profileDir) {
  const fp = pidFilePath(profileDir);
  try {
    if (!fs.existsSync(fp)) return null;
    const raw = fs.readFileSync(fp, 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      const pid = Number(parsed && parsed.pid);
      if (Number.isInteger(pid) && pid > 0) {
        return {
          pid,
          binary: typeof parsed.binary === 'string' ? parsed.binary : null,
          kind: typeof parsed.kind === 'string' ? parsed.kind : null,
          startedAt: Number(parsed.startedAt) || null,
          minimized: typeof parsed.minimized === 'boolean' ? parsed.minimized : null,
        };
      }
      return null;
    }
    const plainPid = Number(raw);
    if (Number.isInteger(plainPid) && plainPid > 0) {
      return { pid: plainPid, binary: null, kind: null, startedAt: null, minimized: null };
    }
  } catch (_) {
    // Ignore malformed PID file
  }
  return null;
}

function writePidRecord(profileDir, record) {
  const fp = pidFilePath(profileDir);
  try {
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(profileDir, 0o700); } catch (_) { /* ignore */ }
    }
    const payload = JSON.stringify(record, null, 2) + '\n';
    const tmp = fp + '.tmp';
    try {
      fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, fp);
    } catch (_) {
      fs.writeFileSync(fp, payload, { encoding: 'utf8', mode: 0o600 });
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (__) { /* ignore */ }
    }
  } catch (_) {
    // Ignore PID file write errors
  }
}

function removePidRecord(profileDir, expectedPid = null) {
  if (!profileDir) return;
  const fp = pidFilePath(profileDir);
  try {
    if (!fs.existsSync(fp)) return;
    if (expectedPid !== null) {
      const rec = readPidRecord(profileDir);
      if (rec && rec.pid !== expectedPid && isPidAlive(rec.pid)) {
        return;
      }
    }
    fs.unlinkSync(fp);
  } catch (_) {
    // Ignore cleanup errors
  }
}

function ensureSecureProfileDir(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(profileDir, 0o700); } catch (_) { /* ignore */ }
  }
}

function normalizeProviderKey(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'gemini' || s === 'google') return 'gemini';
  if (s === 'chatgpt' || s === 'openai' || s === 'gpt') return 'chatgpt';
  if (s === 'claude' || s === 'anthropic') return 'claude';
  if (s === 'deepseek') return 'deepseek';
  if (s === 'kimi' || s === 'moonshot') return 'kimi';
  if (s === 'grok' || s === 'xai') return 'grok';
  return null;
}

function resolveStartupUrls({
  openProviders,
  openConsole,
  consoleUrl,
  profileInitialized,
  isRespawn = false,
}) {
  const urls = [];
  if (openConsole === true && consoleUrl) {
    urls.push(consoleUrl);
  } else if (openConsole !== false && !isRespawn && !profileInitialized && consoleUrl) {
    urls.push(consoleUrl);
  }

  if (Array.isArray(openProviders)) {
    for (const item of openProviders) {
      if (typeof item === 'string' && /^https?:\/\//i.test(item.trim())) {
        urls.push(item.trim());
        continue;
      }
      const key = normalizeProviderKey(item);
      if (key && PROVIDER_URLS[key]) {
        urls.push(PROVIDER_URLS[key]);
      }
    }
  } else if (typeof openProviders === 'string' && openProviders.trim()) {
    for (const part of openProviders.split(',')) {
      const key = normalizeProviderKey(part);
      if (key && PROVIDER_URLS[key]) {
        urls.push(PROVIDER_URLS[key]);
      }
    }
  } else if (!isRespawn && !profileInitialized) {
    urls.push(PROVIDER_URLS.gemini);
  }

  return [...new Set(urls)];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createBrowserManager({
  extensionDir = DEFAULT_EXTENSION_DIR,
  port = 8765,
  getSettings = () => ({}),
  log = () => {},
} = {}) {
  let proc = null;
  let trackedPid = null;
  let startedAt = null;
  let activeBinary = null;
  let activeKind = null;
  let activeProfileDir = null;
  let activeMinimized = true;
  let keepAliveOverride = null;
  let restartCount = 0;
  let consecutiveRespawns = 0;
  let lastExit = null;
  let lastError = null;
  let stopping = false;
  let shuttingDown = false;
  let watchdogTimer = null;
  let respawnTimer = null;
  let respawnScheduledAt = null;

  function currentSettings() {
    const s = (typeof getSettings === 'function' ? getSettings() : null) || {};
    return {
      preferred: typeof s.workerBrowserPreferred === 'string' && s.workerBrowserPreferred.trim()
        ? s.workerBrowserPreferred.trim().toLowerCase()
        : 'auto',
      minimized: typeof s.workerBrowserMinimized === 'boolean' ? s.workerBrowserMinimized : true,
      keepAlive: keepAliveOverride !== null
        ? keepAliveOverride
        : Boolean(s.workerBrowserKeepAlive),
      autoLaunch: Boolean(s.workerBrowserAutoLaunch),
      profileDir: resolveWorkerBrowserProfileDir(s.workerBrowserProfileDir || activeProfileDir || ''),
    };
  }

  function adoptExistingPidIfNeeded(profileDir) {
    if (trackedPid && isPidAlive(trackedPid)) {
      return true;
    }
    if (trackedPid && !isPidAlive(trackedPid)) {
      trackedPid = null;
      proc = null;
      startedAt = null;
    }
    const rec = readPidRecord(profileDir);
    if (rec && isPidAlive(rec.pid)) {
      trackedPid = rec.pid;
      activeBinary = rec.binary || activeBinary;
      activeKind = rec.kind || (activeBinary ? inferBrowserKind(activeBinary) : activeKind);
      startedAt = rec.startedAt || startedAt || Date.now();
      activeProfileDir = profileDir;
      if (typeof rec.minimized === 'boolean') activeMinimized = rec.minimized;
      return true;
    }
    if (rec && !isPidAlive(rec.pid)) {
      removePidRecord(profileDir, rec.pid);
    }
    return false;
  }

  function clearRespawnTimer() {
    if (respawnTimer) {
      clearTimeout(respawnTimer);
      respawnTimer = null;
    }
    respawnScheduledAt = null;
  }

  function clearWatchdogTimer() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function ensureWatchdogRunning() {
    if (watchdogTimer || shuttingDown) return;
    watchdogTimer = setInterval(() => {
      if (shuttingDown || stopping) return;
      const cfg = currentSettings();
      if (trackedPid && !isPidAlive(trackedPid)) {
        const exitedPid = trackedPid;
        trackedPid = null;
        proc = null;
        const aliveDurationMs = startedAt ? (Date.now() - startedAt) : 0;
        startedAt = null;
        lastExit = {
          pid: exitedPid,
          code: null,
          signal: null,
          at: Date.now(),
        };
        removePidRecord(activeProfileDir || cfg.profileDir, exitedPid);
        log(`worker-browser pid ${exitedPid} no longer alive`);
        if (cfg.keepAlive) {
          if (aliveDurationMs >= 30000) consecutiveRespawns = 0;
          scheduleRespawn();
        } else {
          clearWatchdogTimer();
        }
      } else if (!trackedPid && !cfg.keepAlive && !respawnTimer) {
        clearWatchdogTimer();
      }
    }, 5000);
    if (watchdogTimer.unref) watchdogTimer.unref();
  }

  function scheduleRespawn() {
    if (shuttingDown || stopping || respawnTimer) return;
    const cfg = currentSettings();
    if (!cfg.keepAlive) return;
    const backoffMs = Math.min(15000, 3000 * Math.pow(2, consecutiveRespawns));
    consecutiveRespawns += 1;
    respawnScheduledAt = Date.now() + backoffMs;
    log(`worker-browser keepAlive scheduling respawn in ${backoffMs}ms (restartCount=${restartCount + 1})`);
    respawnTimer = setTimeout(() => {
      respawnTimer = null;
      respawnScheduledAt = null;
      if (shuttingDown || stopping || !currentSettings().keepAlive) return;
      restartCount += 1;
      start({
        minimized: true,
        keepAlive: true,
        openConsole: false,
        openProviders: [],
        _isRespawn: true,
      }).catch((err) => {
        lastError = String((err && err.message) || err);
        log('worker-browser respawn error:', lastError);
      });
    }, backoffMs);
    if (respawnTimer.unref) respawnTimer.unref();
  }

  function getStatus() {
    const cfg = currentSettings();
    const profileDir = activeProfileDir || cfg.profileDir;
    const running = adoptExistingPidIfNeeded(profileDir);
    const resolved = resolveWorkerBrowser(cfg.preferred);
    const binary = (running && activeBinary) ? activeBinary : resolved.binary;
    const kind = (running && activeKind) ? activeKind : resolved.kind;

    return {
      running,
      pid: running ? trackedPid : null,
      startedAt: running ? startedAt : null,
      binary,
      kind,
      browserName: BROWSER_DISPLAY_NAMES[kind] || resolved.name || kind,
      browserFound: resolved.found || (running && Boolean(activeBinary)),
      preferred: cfg.preferred,
      availableBrowsers: resolved.availableBrowsers,
      profileDir,
      profileInitialized: isProfileInitialized(profileDir),
      extensionDir,
      minimized: running ? activeMinimized : cfg.minimized,
      keepAlive: cfg.keepAlive,
      autoLaunch: cfg.autoLaunch,
      restartCount,
      respawnScheduledAt,
      lastExit,
      lastError,
    };
  }

  function setKeepAlive(enabled) {
    keepAliveOverride = typeof enabled === 'boolean' ? enabled : null;
    const effective = currentSettings().keepAlive;
    if (!effective) {
      clearRespawnTimer();
    } else if (trackedPid && isPidAlive(trackedPid)) {
      ensureWatchdogRunning();
    }
  }

  async function start(options = {}) {
    const cfg = currentSettings();
    const reqPreferred = options.preferred || options.browser || cfg.preferred || 'auto';
    const reqBinary = typeof options.binary === 'string' ? options.binary.trim() : '';
    const profileDir = resolveWorkerBrowserProfileDir(options.profileDir || cfg.profileDir);
    const minimized = typeof options.minimized === 'boolean' ? options.minimized : cfg.minimized;
    const dryRun = options.dryRun === true;
    const isRespawn = options._isRespawn === true;

    if (!dryRun && typeof options.keepAlive === 'boolean') {
      keepAliveOverride = options.keepAlive;
    }

    const resolved = resolveWorkerBrowser(reqPreferred, reqBinary);
    const profileInitialized = isProfileInitialized(profileDir);
    const consoleUrl = typeof options.consoleUrl === 'string' && options.consoleUrl.trim()
      ? options.consoleUrl.trim()
      : `http://127.0.0.1:${port}/?workerBrowser=1`;

    const startupUrls = resolveStartupUrls({
      openProviders: options.openProviders !== undefined
        ? options.openProviders
        : (dryRun && options.openProviders === undefined ? ['gemini'] : undefined),
      openConsole: options.openConsole,
      consoleUrl,
      profileInitialized,
      isRespawn,
    });

    const args = buildWorkerBrowserArgs({
      profileDir,
      extensionDir,
      minimized,
      startupUrls,
    });

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        running: adoptExistingPidIfNeeded(profileDir),
        binary: resolved.binary,
        kind: resolved.kind,
        browserName: resolved.name,
        browserFound: resolved.found,
        availableBrowsers: resolved.availableBrowsers,
        profileDir,
        profileInitialized,
        extensionDir,
        minimized,
        keepAlive: typeof options.keepAlive === 'boolean' ? options.keepAlive : cfg.keepAlive,
        args,
      };
    }

    stopping = false;
    clearRespawnTimer();

    // Recognize already-running Worker Browser (including across relay restarts via PID file)
    if (adoptExistingPidIfNeeded(profileDir)) {
      if (currentSettings().keepAlive) {
        ensureWatchdogRunning();
      }
      // If caller explicitly requested a visible Login Window with provider URLs while running,
      // ask the existing profile singleton to open those URLs without replacing trackedPid.
      if (options.minimized === false && startupUrls.length > 0 && (activeBinary || resolved.found)) {
        try {
          const opener = spawn(activeBinary || resolved.binary, [
            `--user-data-dir=${profileDir}`,
            ...startupUrls,
          ], {
            detached: true,
            stdio: 'ignore',
            windowsHide: false,
          });
          opener.on('error', () => { /* ignore */ });
          opener.unref();
        } catch (_) { /* ignore */ }
      }
      return {
        ok: true,
        alreadyRunning: true,
        ...getStatus(),
        args,
      };
    }

    if (!resolved.found) {
      lastError = '未检测到可用的 Chromium 内核浏览器（Edge / Chromium / Brave / Chrome）。请安装浏览器或设置 GB_BROWSER_BIN。';
      return {
        ok: false,
        status: 404,
        error: {
          code: 'BROWSER_NOT_FOUND',
          message: lastError,
        },
        data: getStatus(),
      };
    }

    ensureSecureProfileDir(profileDir);
    lastError = null;

    let child;
    try {
      child = spawn(resolved.binary, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch (e) {
      lastError = String((e && e.message) || e);
      return {
        ok: false,
        status: 500,
        error: {
          code: 'BROWSER_LAUNCH_FAILED',
          message: `启动专用工作浏览器失败: ${lastError}`,
        },
        data: getStatus(),
      };
    }

    const spawnedPid = child.pid || null;
    if (!spawnedPid) {
      lastError = '浏览器进程未能分配有效 PID';
      return {
        ok: false,
        status: 500,
        error: {
          code: 'BROWSER_LAUNCH_FAILED',
          message: lastError,
        },
        data: getStatus(),
      };
    }

    proc = child;
    trackedPid = spawnedPid;
    startedAt = Date.now();
    activeBinary = resolved.binary;
    activeKind = resolved.kind;
    activeProfileDir = profileDir;
    activeMinimized = minimized;

    writePidRecord(profileDir, {
      pid: spawnedPid,
      binary: resolved.binary,
      kind: resolved.kind,
      startedAt,
      profileDir,
      minimized,
    });

    child.on('error', (err) => {
      lastError = String((err && err.message) || err);
      log('worker-browser process error:', lastError);
    });

    child.on('exit', (code, signal) => {
      const aliveDurationMs = startedAt ? (Date.now() - startedAt) : 0;
      lastExit = {
        pid: spawnedPid,
        code: code !== undefined ? code : null,
        signal: signal || null,
        at: Date.now(),
      };
      if (trackedPid === spawnedPid) {
        trackedPid = null;
        proc = null;
        startedAt = null;
        removePidRecord(profileDir, spawnedPid);
      }
      log(`worker-browser exited (pid=${spawnedPid}, code=${code}, signal=${signal})`);
      if (!shuttingDown && !stopping && currentSettings().keepAlive) {
        if (aliveDurationMs >= 30000) consecutiveRespawns = 0;
        scheduleRespawn();
      }
    });

    child.unref();
    ensureWatchdogRunning();
    log(`worker-browser started: ${resolved.name} (pid=${spawnedPid}, profile=${profileDir}, minimized=${minimized})`);

    return {
      ok: true,
      alreadyRunning: false,
      ...getStatus(),
      args,
    };
  }

  function terminatePidGracefullySync(pid) {
    if (!pid || !isPidAlive(pid)) return;
    if (process.platform === 'win32') {
      try {
        // Omit /F first so Chromium flushes cookies & profile state cleanly
        spawnSync('taskkill', ['/PID', String(pid), '/T'], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
      } catch (_) { /* ignore */ }
    } else {
      try {
        process.kill(pid, 'SIGTERM');
      } catch (_) { /* ignore */ }
    }
  }

  function terminatePidForceSync(pid) {
    if (!pid || !isPidAlive(pid)) return;
    if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
      } catch (_) { /* ignore */ }
    } else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (_) { /* ignore */ }
    }
  }

  async function stop({ disableKeepAlive = true } = {}) {
    stopping = true;
    clearRespawnTimer();
    clearWatchdogTimer();

    if (disableKeepAlive) {
      keepAliveOverride = false;
    }

    const cfg = currentSettings();
    const profileDir = activeProfileDir || cfg.profileDir;
    adoptExistingPidIfNeeded(profileDir);
    const targetPid = trackedPid;

    if (targetPid && isPidAlive(targetPid)) {
      terminatePidGracefullySync(targetPid);
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && isPidAlive(targetPid)) {
        await sleep(100);
      }
      if (isPidAlive(targetPid)) {
        terminatePidForceSync(targetPid);
        await sleep(150);
      }
    }

    trackedPid = null;
    proc = null;
    startedAt = null;
    consecutiveRespawns = 0;
    removePidRecord(profileDir, targetPid);

    return {
      ok: true,
      ...getStatus(),
    };
  }

  function shutdown() {
    shuttingDown = true;
    clearRespawnTimer();
    clearWatchdogTimer();

    if (process.env.GB_KILL_BROWSER_ON_EXIT === '1') {
      const cfg = currentSettings();
      const profileDir = activeProfileDir || cfg.profileDir;
      adoptExistingPidIfNeeded(profileDir);
      const targetPid = trackedPid;
      if (targetPid && isPidAlive(targetPid)) {
        terminatePidGracefullySync(targetPid);
      }
      trackedPid = null;
      proc = null;
      startedAt = null;
      removePidRecord(profileDir, targetPid);
    }
  }

  return {
    start,
    stop,
    getStatus,
    setKeepAlive,
    shutdown,
  };
}
