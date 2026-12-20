'use strict';

// Gemini Bridge - MV3 service worker (works in Edge and Chrome).
// Maintains a WebSocket to the local relay (ws://127.0.0.1:8765/ws) with persistent
// multi-session identity, multi-provider tab discovery, dedicated background worker tab pool,
// human-tab non-hijacking, /u/<N>/ multi-account inheritance, and two-stage concurrent launch locks.

const DEFAULT_RELAY = 'ws://127.0.0.1:8765/ws';
const CANDIDATE_RELAY_PORTS = [8765, 8767, 8768, 8769, 8770, 18765];

const PROVIDERS = {
  gemini: {
    name: 'gemini',
    label: 'Gemini',
    aliases: ['gemini', 'google', 'bard'],
    hosts: ['gemini.google.com'],
    fixtureOrigins: ['http://127.0.0.1:8788', 'http://localhost:8788'],
    urlPatterns: [
      'https://gemini.google.com/*',
      'http://127.0.0.1:8788/*',
      'http://localhost:8788/*',
    ],
    urlPrefixes: [
      'https://gemini.google.com/',
      'http://127.0.0.1:8788/',
      'http://localhost:8788/',
    ],
    defaultUrl: 'https://gemini.google.com/app',
  },
  chatgpt: {
    name: 'chatgpt',
    label: 'ChatGPT',
    aliases: ['chatgpt', 'openai', 'gpt'],
    hosts: ['chatgpt.com', 'chat.openai.com'],
    urlPatterns: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
    urlPrefixes: ['https://chatgpt.com/', 'https://chat.openai.com/'],
    defaultUrl: 'https://chatgpt.com/',
  },
  claude: {
    name: 'claude',
    label: 'Claude',
    aliases: ['claude', 'anthropic'],
    hosts: ['claude.ai'],
    urlPatterns: ['https://claude.ai/*'],
    urlPrefixes: ['https://claude.ai/'],
    defaultUrl: 'https://claude.ai/new',
  },
  deepseek: {
    name: 'deepseek',
    label: 'DeepSeek',
    aliases: ['deepseek'],
    hosts: ['chat.deepseek.com'],
    urlPatterns: ['https://chat.deepseek.com/*'],
    urlPrefixes: ['https://chat.deepseek.com/'],
    defaultUrl: 'https://chat.deepseek.com/',
  },
  kimi: {
    name: 'kimi',
    label: 'Kimi',
    aliases: ['kimi', 'moonshot'],
    hosts: ['kimi.moonshot.cn', 'kimi.com', 'www.kimi.com'],
    hostSuffixes: ['.kimi.com'],
    urlPatterns: ['https://kimi.moonshot.cn/*', 'https://kimi.com/*', 'https://*.kimi.com/*'],
    urlPrefixes: ['https://kimi.moonshot.cn/', 'https://kimi.com/', 'https://www.kimi.com/'],
    defaultUrl: 'https://kimi.com/',
  },
  grok: {
    name: 'grok',
    label: 'Grok',
    aliases: ['grok', 'xai'],
    hosts: ['grok.com', 'www.grok.com'],
    hostSuffixes: ['.grok.com'],
    urlPatterns: ['https://grok.com/*', 'https://*.grok.com/*'],
    urlPrefixes: ['https://grok.com/', 'https://www.grok.com/'],
    defaultUrl: 'https://grok.com/',
  },
};

const PROVIDER_NAMES = Object.keys(PROVIDERS);
const ALL_PROVIDER_PATTERNS = Object.values(PROVIDERS).flatMap((p) => p.urlPatterns);
const DEFAULT_MIN_INTERVAL_MS = 15000;
const DEFAULT_JITTER_MS = 15000;
const DEFAULT_DAILY_LIMIT = 100;
const DEFAULT_MAX_POOL_TABS = 6;
const RECENT_WORKER_BINDING_MS = 45000;
const LAUNCH_GATE_SAFETY_TIMEOUT_MS = 8000;

function detectProviderFromUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch (_) {
    return null;
  }
  const origin = parsed.origin.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  for (const cfg of Object.values(PROVIDERS)) {
    if (Array.isArray(cfg.fixtureOrigins) && cfg.fixtureOrigins.includes(origin)) {
      return cfg.name;
    }
    if (parsed.protocol === 'https:') {
      if (Array.isArray(cfg.hosts) && cfg.hosts.includes(host)) return cfg.name;
      if (Array.isArray(cfg.hostSuffixes) && cfg.hostSuffixes.some((suf) => host.endsWith(suf))) {
        return cfg.name;
      }
    }
  }
  return null;
}

function normalizeProvider(raw, chatUrl) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s) {
    for (const cfg of Object.values(PROVIDERS)) {
      if (cfg.name === s || (Array.isArray(cfg.aliases) && cfg.aliases.includes(s))) {
        return cfg.name;
      }
    }
  }
  const fromUrl = detectProviderFromUrl(chatUrl);
  if (fromUrl) return fromUrl;
  return 'gemini';
}

function isSupportedProviderUrl(url) {
  return detectProviderFromUrl(url) !== null;
}

function generateSessionId() {
  const bytes = new Uint8Array(8);
  try {
    crypto.getRandomValues(bytes);
  } catch (_) {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  return 'gb-ext-' + hex;
}

function isValidSessionId(id) {
  return typeof id === 'string' && /^gb-ext-[0-9a-f]{8,32}$/i.test(id.trim());
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
function localDateKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function log(...args) {
  try { console.log('[GeminiBridge]', ...args); } catch (_) { /* ignore */ }
}

class BridgeError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.data = data;
  }
}

let socket = null;
let sessionId = '';
let relayUrl = DEFAULT_RELAY;
let relayUrlManual = false;
let relayToken = '';
let relayTokenManual = false;
let reconnectDelayMs = 1000;
let reconnectTimer = null;
let consecutiveFailures = 0;
let connectEpoch = 0;
let lastError = '';
let cachedAvailableProviders = [];
let lastAnnouncedProvidersKey = '';
let lastAnnouncedTabsKey = '';
let providersSyncTimer = null;
let initPromise = null;

// Dedicated Worker Tab Pool state
const createdTabs = new Set();
const tabMeta = new Map(); // tabId -> { provider, createdByUs, lastUsedAt, lastUsedSeq, boundWorkerId }
const workerTabBindings = new Map(); // workerId -> tabId
const busyTabs = new Set(); // tabIds currently executing an ask command
let maxPoolTabs = DEFAULT_MAX_POOL_TABS;
let tabUsageSeq = 0;
let busyKeepaliveTimer = null;

// Two-stage concurrency lock (per-provider staggered launch gates + parallel generation)
const providerLaunchChains = new Map(); // provider -> Promise
const lastLaunchAt = new Map(); // provider -> timestamp ms
const pendingSubmitSignals = new Map(); // cmdId -> releaseFn

// Auxiliary non-ask serial chain (for clickPermission) + rate limiting / daily quota
let auxLockChain = Promise.resolve();
let pacingMinIntervalMs = DEFAULT_MIN_INTERVAL_MS;
let pacingJitterMs = DEFAULT_JITTER_MS;
let pacingDailyLimit = DEFAULT_DAILY_LIMIT;
let lastAskFinishedAt = 0;
let dailyDate = localDateKey();
let dailyAsks = 0;

function enqueueAux(fn) {
  const run = auxLockChain.then(fn);
  auxLockChain = run.then(() => undefined, () => undefined);
  return run;
}

function enqueueProviderLaunch(provider, fn) {
  const key = provider || 'gemini';
  const prev = providerLaunchChains.get(key) || Promise.resolve();
  const run = prev.then(fn);
  const settled = run.then(() => undefined, () => undefined);
  providerLaunchChains.set(key, settled);
  return run;
}

function updateMaxPoolTabs(raw) {
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 1) {
    maxPoolTabs = Math.min(12, Math.max(1, Math.floor(n)));
  }
  return maxPoolTabs;
}

function touchTabMeta(tabId, patch = {}) {
  if (tabId == null) return null;
  const prev = tabMeta.get(tabId);
  const next = {
    provider: patch.provider !== undefined ? patch.provider : ((prev && prev.provider) || 'gemini'),
    createdByUs: patch.createdByUs !== undefined
      ? Boolean(patch.createdByUs)
      : Boolean((prev && prev.createdByUs) || createdTabs.has(tabId)),
    lastUsedAt: patch.lastUsedAt !== undefined ? patch.lastUsedAt : Date.now(),
    lastUsedSeq: ++tabUsageSeq,
    boundWorkerId: patch.boundWorkerId !== undefined ? patch.boundWorkerId : ((prev && prev.boundWorkerId) || null),
  };
  tabMeta.set(tabId, next);
  return next;
}

function bindWorkerToTab(workerId, tabId, provider) {
  const wid = typeof workerId === 'string' ? workerId.trim() : '';
  if (!wid || tabId == null) return;
  if (workerTabBindings.has(wid)) {
    const prevTid = workerTabBindings.get(wid);
    if (prevTid !== tabId && tabMeta.has(prevTid)) {
      const prevMeta = tabMeta.get(prevTid);
      if (prevMeta && prevMeta.boundWorkerId === wid) {
        prevMeta.boundWorkerId = null;
      }
    }
  }
  const existingMeta = tabMeta.get(tabId);
  if (existingMeta && existingMeta.boundWorkerId && existingMeta.boundWorkerId !== wid) {
    if (workerTabBindings.get(existingMeta.boundWorkerId) === tabId) {
      workerTabBindings.delete(existingMeta.boundWorkerId);
    }
  }
  workerTabBindings.set(wid, tabId);
  touchTabMeta(tabId, {
    provider: provider || (existingMeta && existingMeta.provider) || 'gemini',
    boundWorkerId: wid,
    lastUsedAt: Date.now(),
  });
}

function syncBusyKeepalive() {
  if (busyTabs.size > 0) {
    if (!busyKeepaliveTimer) {
      busyKeepaliveTimer = setInterval(() => {
        if (busyTabs.size === 0) {
          clearInterval(busyKeepaliveTimer);
          busyKeepaliveTimer = null;
          return;
        }
        try {
          if (chrome.runtime && typeof chrome.runtime.getPlatformInfo === 'function') {
            Promise.resolve(chrome.runtime.getPlatformInfo()).catch(() => {});
          }
        } catch (_) { /* ignore */ }
        for (const tid of Array.from(busyTabs)) {
          try {
            if (chrome.tabs && typeof chrome.tabs.get === 'function') {
              Promise.resolve(chrome.tabs.get(tid)).catch(() => {});
            }
          } catch (_) { /* ignore */ }
        }
      }, 10000);
      if (busyKeepaliveTimer && typeof busyKeepaliveTimer.unref === 'function') {
        busyKeepaliveTimer.unref();
      }
    }
  } else if (busyKeepaliveTimer) {
    clearInterval(busyKeepaliveTimer);
    busyKeepaliveTimer = null;
  }
}

function cleanupRemovedTab(tabId) {
  if (tabId == null) return;
  const hadCreated = createdTabs.delete(tabId);
  const hadBusy = busyTabs.delete(tabId);
  const meta = tabMeta.get(tabId);
  if (meta && meta.boundWorkerId && workerTabBindings.get(meta.boundWorkerId) === tabId) {
    workerTabBindings.delete(meta.boundWorkerId);
  }
  for (const [wid, tid] of Array.from(workerTabBindings.entries())) {
    if (tid === tabId) workerTabBindings.delete(wid);
  }
  tabMeta.delete(tabId);
  syncBusyKeepalive();
  if (hadCreated || hadBusy) emitSessionTabsEvent();
}

function getPoolStatus() {
  return {
    tabPool: true,
    maxPoolTabs,
    busyTabCount: busyTabs.size,
    managedTabCount: createdTabs.size,
    createdTabIds: [...createdTabs],
  };
}

function emitSessionTabsEvent({ force = false } = {}) {
  const busyTabCount = busyTabs.size;
  const managedTabCount = createdTabs.size;
  const key = `${busyTabCount}:${managedTabCount}:${maxPoolTabs}`;
  if (!force && key === lastAnnouncedTabsKey) return;
  if (!isOpen()) return;
  lastAnnouncedTabsKey = key;
  reply({
    type: 'event',
    event: 'session.tabs',
    sessionId,
    data: {
      busyTabCount,
      managedTabCount,
    },
  });
}

function refreshDailyCounter() {
  const today = localDateKey();
  if (dailyDate !== today) {
    dailyDate = today;
    dailyAsks = 0;
  }
}

async function persistQuotaState() {
  try {
    if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === 'function') {
      await chrome.storage.local.set({ dailyDate, dailyAsks, lastAskFinishedAt });
    }
  } catch (e) {
    log('persistQuotaState failed', e);
  }
}

function isOpen() {
  return !!socket && socket.readyState === WebSocket.OPEN;
}

function isValidWsRelayUrl(url) {
  return typeof url === 'string' && /^wss?:\/\/[^\s]+$/i.test(url.trim());
}

function isDefaultLoopbackRelay(url) {
  const s = typeof url === 'string' ? url.trim().toLowerCase() : '';
  return s === 'ws://127.0.0.1:8765/ws' || s === 'ws://localhost:8765/ws';
}

function isGeminiBridgeStatusJson(json) {
  return !!(
    json &&
    json.ok === true &&
    json.data &&
    Array.isArray(json.data.supportedProviders) &&
    typeof json.data.extensionConnected === 'boolean'
  );
}

async function loadRelayDefaults() {
  const out = { relayUrl: DEFAULT_RELAY, relayToken: '' };
  try {
    if (!chrome.runtime || typeof chrome.runtime.getURL !== 'function') return out;
    const defaultsUrl = chrome.runtime.getURL('relay-defaults.json');
    const res = await fetch(defaultsUrl, { cache: 'no-store' });
    if (res && res.ok) {
      const json = await res.json();
      if (json && isValidWsRelayUrl(json.relayUrl)) {
        out.relayUrl = json.relayUrl.trim();
      }
      if (json && typeof json.relayToken === 'string' && json.relayToken.trim()) {
        out.relayToken = json.relayToken.trim();
      } else if (json && typeof json.token === 'string' && json.token.trim()) {
        out.relayToken = json.token.trim();
      }
    }
  } catch (e) {
    log('loadRelayDefaults failed', e);
  }
  return out;
}

async function loadDefaultRelayUrl() {
  const defaults = await loadRelayDefaults();
  return defaults.relayUrl;
}

async function probeRelayPort(port) {
  try {
    const fetchOpts = { signal: AbortSignal.timeout(600) };
    if (relayToken) {
      fetchOpts.headers = { 'x-bridge-token': relayToken };
    }
    const res = await fetch('http://127.0.0.1:' + port + '/status', fetchOpts);
    if (!res || !res.ok) return null;
    const json = await res.json();
    if (isGeminiBridgeStatusJson(json)) {
      return 'ws://127.0.0.1:' + port + '/ws';
    }
  } catch (_) {
    // Port closed, timed out, or non-Gemini-Bridge service
  }
  return null;
}

async function discoverRelayUrl() {
  const results = await Promise.all(CANDIDATE_RELAY_PORTS.map((p) => probeRelayPort(p)));
  for (const found of results) {
    if (found) return found;
  }
  return null;
}

async function computeAvailableProviders() {
  const found = new Set();
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ALL_PROVIDER_PATTERNS });
  } catch (_) {
    try {
      tabs = await chrome.tabs.query({});
    } catch (__) {
      tabs = [];
    }
  }
  if (Array.isArray(tabs)) {
    for (const t of tabs) {
      if (!t || typeof t.url !== 'string') continue;
      const p = detectProviderFromUrl(t.url);
      if (p) found.add(p);
    }
  }
  const ordered = PROVIDER_NAMES.filter((name) => found.has(name));
  cachedAvailableProviders = ordered;
  return ordered;
}

async function syncAvailableProviders({ forceEmit = false } = {}) {
  const providers = await computeAvailableProviders();
  const key = providers.join(',');
  if ((forceEmit || key !== lastAnnouncedProvidersKey) && isOpen()) {
    lastAnnouncedProvidersKey = key;
    reply({
      type: 'event',
      event: 'session.providers',
      sessionId,
      data: { availableProviders: providers },
    });
  }
  return providers;
}

function scheduleProvidersSync() {
  if (providersSyncTimer) return;
  providersSyncTimer = setTimeout(() => {
    providersSyncTimer = null;
    syncAvailableProviders().catch(() => {});
  }, 250);
  if (providersSyncTimer && typeof providersSyncTimer.unref === 'function') {
    providersSyncTimer.unref();
  }
}

async function loadSettings() {
  try {
    const storagePromise = (chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === 'function')
      ? Promise.resolve(chrome.storage.local.get([
        'sessionId',
        'relayUrl',
        'relayToken',
        'relayTokenManual',
        'relayUrlManual',
        'dailyDate',
        'dailyAsks',
        'lastAskFinishedAt',
      ]))
      : Promise.resolve({});
    const [savedRaw, defaults] = await Promise.all([
      storagePromise,
      loadRelayDefaults(),
    ]);
    const saved = savedRaw || {};

    if (isValidSessionId(saved.sessionId)) {
      sessionId = saved.sessionId.trim();
    } else if (!isValidSessionId(sessionId)) {
      sessionId = generateSessionId();
      if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === 'function') {
        await chrome.storage.local.set({ sessionId });
      }
    }

    if (saved.relayUrlManual === true && typeof saved.relayUrl === 'string' && saved.relayUrl.trim()) {
      relayUrlManual = true;
      relayUrl = saved.relayUrl.trim();
    } else {
      relayUrlManual = false;
      relayUrl = defaults.relayUrl;
    }

    if (typeof saved.relayToken === 'string' && saved.relayToken.length > 0) {
      relayToken = saved.relayToken;
      relayTokenManual = saved.relayTokenManual !== false;
    } else if (saved.relayTokenManual === true) {
      relayToken = typeof saved.relayToken === 'string' ? saved.relayToken : '';
      relayTokenManual = true;
    } else {
      relayTokenManual = false;
      relayToken = defaults.relayToken || '';
    }

    const today = localDateKey();
    if (saved.dailyDate === today && Number.isFinite(saved.dailyAsks) && saved.dailyAsks >= 0) {
      dailyDate = today;
      dailyAsks = saved.dailyAsks;
    } else {
      dailyDate = today;
      dailyAsks = 0;
    }
    if (Number.isFinite(saved.lastAskFinishedAt) && saved.lastAskFinishedAt > 0) {
      lastAskFinishedAt = saved.lastAskFinishedAt;
    }
    await computeAvailableProviders();
  } catch (e) {
    log('loadSettings failed', e);
    if (!isValidSessionId(sessionId)) sessionId = generateSessionId();
  }
}

function ensureInitialized() {
  if (!initPromise) {
    initPromise = loadSettings().finally(() => {
      initPromise = null;
    });
  }
  return initPromise;
}

function buildUrl() {
  if (!relayToken) return relayUrl;
  return relayUrl + (relayUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(relayToken);
}

function setBadge(on) {
  try {
    if (chrome.action && typeof chrome.action.setBadgeText === 'function') {
      chrome.action.setBadgeText({ text: on ? 'ON' : '' });
      if (on && typeof chrome.action.setBadgeBackgroundColor === 'function') {
        chrome.action.setBadgeBackgroundColor({ color: '#1a7f37' });
      }
    }
  } catch (_) { /* ignore */ }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(Math.round(reconnectDelayMs * 1.6), 10000);
  const epoch = connectEpoch;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (epoch !== connectEpoch) return;
    if (consecutiveFailures >= 1 && (!relayUrlManual || isDefaultLoopbackRelay(relayUrl))) {
      try {
        if (!relayTokenManual) {
          const defaults = await loadRelayDefaults();
          if (defaults.relayToken && defaults.relayToken !== relayToken) {
            relayToken = defaults.relayToken;
          }
        }
        const discovered = await discoverRelayUrl();
        if (epoch !== connectEpoch) return;
        if (discovered && discovered !== relayUrl) {
          log('discovered Gemini Bridge relay at', discovered, '(was', relayUrl + ')');
          relayUrl = discovered;
          reconnectDelayMs = 1000;
          if (!relayUrlManual && chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === 'function') {
            Promise.resolve(chrome.storage.local.set({ relayUrl: discovered, relayUrlManual: false })).catch(() => {});
          }
        }
      } catch (e) {
        log('discoverRelayUrl failed', e);
      }
    }
    if (epoch !== connectEpoch) return;
    connect();
  }, delay);
  if (reconnectTimer && typeof reconnectTimer.unref === 'function') {
    reconnectTimer.unref();
  }
}

function getManifestVersion() {
  try {
    if (chrome.runtime && typeof chrome.runtime.getManifest === 'function') {
      const m = chrome.runtime.getManifest();
      if (m && m.version) return m.version;
    }
  } catch (_) { /* ignore */ }
  return '0.5.2';
}

function connect() {
  if (typeof WebSocket !== 'function') return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;

  if (!isValidSessionId(sessionId)) {
    ensureInitialized().then(connect);
    return;
  }

  let s;
  try {
    s = new WebSocket(buildUrl());
  } catch (e) {
    lastError = String((e && e.message) || e);
    consecutiveFailures += 1;
    scheduleReconnect();
    return;
  }
  socket = s;

  s.onopen = () => {
    if (socket !== s) return;
    consecutiveFailures = 0;
    reconnectDelayMs = 1000;
    lastError = '';
    lastAnnouncedTabsKey = '';
    setBadge(true);
    const initialProviders = Array.isArray(cachedAvailableProviders) ? cachedAvailableProviders : [];
    lastAnnouncedProvidersKey = initialProviders.join(',');
    try {
      s.send(JSON.stringify({
        type: 'hello',
        role: 'extension',
        version: getManifestVersion(),
        ua: (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : 'GeminiBridge-MV3',
        sessionId,
        availableProviders: initialProviders,
        tabPool: true,
        maxPoolTabs,
        busyTabCount: busyTabs.size,
        managedTabCount: createdTabs.size,
      }));
    } catch (_) { /* ignore */ }
    log('connected to relay', relayUrl, 'sessionId=' + sessionId, 'maxPoolTabs=' + maxPoolTabs);
    // Refresh open provider tabs right after handshake in case tabs changed while disconnected.
    syncAvailableProviders().catch(() => {});
  };

  s.onmessage = (ev) => {
    if (socket !== s) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'welcome' || msg.type === 'helloAck') {
      if (msg.pacing && typeof msg.pacing === 'object') {
        if (Number.isFinite(msg.pacing.minIntervalMs) && msg.pacing.minIntervalMs >= 0) pacingMinIntervalMs = msg.pacing.minIntervalMs;
        if (Number.isFinite(msg.pacing.jitterMs) && msg.pacing.jitterMs >= 0) pacingJitterMs = msg.pacing.jitterMs;
        if (Number.isFinite(msg.pacing.dailyLimit) && msg.pacing.dailyLimit >= 0) pacingDailyLimit = msg.pacing.dailyLimit;
        if (msg.pacing.maxPoolTabs != null) updateMaxPoolTabs(msg.pacing.maxPoolTabs);
      }
      if (msg.maxPoolTabs != null) updateMaxPoolTabs(msg.maxPoolTabs);
      if (msg.data && typeof msg.data === 'object' && msg.data.maxPoolTabs != null) {
        updateMaxPoolTabs(msg.data.maxPoolTabs);
      }
      return;
    }
    if (msg.type === 'cmd') onCommand(msg);
    // keepalive frames are intentionally ignored; receiving them keeps the SW alive.
  };

  s.onerror = () => {
    if (socket === s) {
      lastError = 'WebSocket connection error';
    }
  };

  s.onclose = () => {
    if (socket !== s) return;
    socket = null;
    consecutiveFailures += 1;
    setBadge(false);
    scheduleReconnect();
  };
}

function reply(obj) {
  if (!isOpen()) return;
  try { socket.send(JSON.stringify(obj)); } catch (e) { log('reply failed', e); }
}

function assertDailyQuotaAvailable() {
  refreshDailyCounter();
  if (pacingDailyLimit > 0 && dailyAsks >= pacingDailyLimit) {
    throw new BridgeError(
      'DAILY_LIMIT_EXCEEDED',
      `已达到今日调用上限（${dailyAsks}/${pacingDailyLimit}），请明日再试或调整 GB_DAILY_LIMIT`,
      { dailyDate, dailyAsks, dailyLimit: pacingDailyLimit },
    );
  }
}

async function enforceStage1LaunchPacing(provider) {
  assertDailyQuotaAvailable();
  if (pacingMinIntervalMs <= 0 && pacingJitterMs <= 0) return;

  const prevProviderLaunch = lastLaunchAt.get(provider) || 0;
  if (busyTabs.size === 0 && lastAskFinishedAt > 0) {
    const gap = pacingMinIntervalMs + (pacingJitterMs > 0 ? randInt(0, pacingJitterMs) : 0);
    const wait = lastAskFinishedAt + gap - Date.now();
    if (wait > 0) {
      log('rate-limit cooldown waiting', wait, 'ms');
      await sleep(wait);
    }
  } else if (prevProviderLaunch > 0) {
    const staggerGap = Math.min(pacingMinIntervalMs, 4000) +
      (pacingJitterMs > 0 ? randInt(0, Math.min(pacingJitterMs, 2000)) : 0);
    const wait = prevProviderLaunch + staggerGap - Date.now();
    if (wait > 0) {
      log('staggered provider launch waiting', provider, wait, 'ms');
      await sleep(wait);
    }
  }
  assertDailyQuotaAvailable();
}

async function closeManagedTabs({ force = false } = {}) {
  let closed = 0;
  let skippedBusy = 0;
  for (const tid of Array.from(createdTabs)) {
    if (!force && busyTabs.has(tid)) {
      skippedBusy += 1;
      continue;
    }
    cleanupRemovedTab(tid);
    try {
      await chrome.tabs.remove(tid);
      closed += 1;
    } catch (_) {
      // already gone
    }
  }
  scheduleProvidersSync();
  emitSessionTabsEvent();
  return {
    closed,
    skippedBusy,
    busyTabCount: busyTabs.size,
    managedTabCount: createdTabs.size,
  };
}

async function onCommand(msg) {
  const { id, cmd, payload } = msg;
  if (!id) return;
  try {
    const rawPayload = (payload && typeof payload === 'object') ? payload : {};
    const readOnly = typeof rawPayload.readOnly === 'boolean'
      ? rawPayload.readOnly
      : Boolean(msg.readOnly);
    const cmdPayload = cmd === 'ask'
      ? { ...rawPayload, readOnly }
      : (readOnly ? { ...rawPayload, readOnly: true } : rawPayload);
    if (cmdPayload.maxPoolTabs != null) {
      updateMaxPoolTabs(cmdPayload.maxPoolTabs);
    }
    let data;
    const forceNewTab = !!cmdPayload.newTab;
    const chatUrl = typeof cmdPayload.chatUrl === 'string' ? cmdPayload.chatUrl.trim() : '';
    const provider = normalizeProvider(cmdPayload.provider, chatUrl);

    if (cmd === 'ping') {
      const availableProviders = await computeAvailableProviders();
      data = {
        pong: true,
        t: Date.now(),
        version: getManifestVersion(),
        sessionId,
        providers: PROVIDER_NAMES,
        availableProviders,
        tabPool: true,
        maxPoolTabs,
        busyTabCount: busyTabs.size,
        managedTabCount: createdTabs.size,
      };
    } else if (cmd === 'poolStatus') {
      data = getPoolStatus();
    } else if (cmd === 'probe') {
      data = await runOnTab(
        { id, cmd, payload: cmdPayload },
        { provider, createIfMissing: true, readyTimeoutMs: 25000, forceNewTab, chatUrl },
      );
    } else if (cmd === 'ask') {
      data = await executeConcurrentAsk({ id, payload: cmdPayload, provider, chatUrl, forceNewTab });
    } else if (cmd === 'clickPermission') {
      // Explicit, user-confirmed click on a permission-prompt button in the current provider tab.
      // Never creates or switches tabs.
      data = await enqueueAux(() =>
        runOnTab(
          { id, cmd, payload: cmdPayload },
          { provider, createIfMissing: false, readyTimeoutMs: 25000, forceNewTab: false, chatUrl },
        ),
      );
    } else if (cmd === 'closeOurs') {
      data = await closeManagedTabs({ force: Boolean(payload && payload.force === true) });
    } else {
      throw new BridgeError('UNKNOWN_COMMAND', 'unknown command: ' + cmd);
    }
    reply({ type: 'result', id, ok: true, data });
  } catch (err) {
    reply({
      type: 'result',
      id,
      ok: false,
      error: {
        code: (err && err.code) || 'ERROR',
        message: String((err && err.message) || err),
        data: err && err.data,
      },
    });
  }
}

function normalizeUrlBase(url) {
  if (typeof url !== 'string') return '';
  return url.trim().split('#')[0].split('?')[0].replace(/\/+$/, '');
}

function urlMatchesChat(tabUrl, targetUrl) {
  if (typeof tabUrl !== 'string' || typeof targetUrl !== 'string') return false;
  const a = tabUrl.trim();
  const b = targetUrl.trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const baseA = normalizeUrlBase(a);
  const baseB = normalizeUrlBase(b);
  if (!baseA || !baseB) return false;
  return baseA === baseB || baseA.startsWith(baseB + '/');
}

async function queryAllOpenTabs() {
  try {
    const all = await chrome.tabs.query({});
    return Array.isArray(all) ? all : [];
  } catch (_) {
    return [];
  }
}

async function queryProviderTabs(provider = 'gemini') {
  const cfg = PROVIDERS[provider] || PROVIDERS.gemini;
  let tabs = [];
  try {
    const queried = await chrome.tabs.query({ url: cfg.urlPatterns });
    if (Array.isArray(queried)) {
      tabs = queried.filter((t) => t && typeof t.url === 'string' && detectProviderFromUrl(t.url) === cfg.name);
    }
  } catch (_) {
    tabs = [];
  }
  if (!tabs.length) {
    const all = await queryAllOpenTabs();
    tabs = all.filter((t) => t && typeof t.url === 'string' && detectProviderFromUrl(t.url) === cfg.name);
  }
  return tabs;
}

async function safeGetTab(tabId, knownTabs = []) {
  if (tabId == null) return null;
  if (chrome.tabs && typeof chrome.tabs.get === 'function') {
    try {
      const t = await chrome.tabs.get(tabId);
      if (t && t.id != null) return t;
      return null;
    } catch (_) {
      return null;
    }
  }
  if (Array.isArray(knownTabs)) {
    const hit = knownTabs.find((t) => t && t.id === tabId);
    if (hit) return hit;
  }
  const all = await queryAllOpenTabs();
  return all.find((t) => t && t.id === tabId) || null;
}

// Preserve Google /u/<N>/ multi-account path prefix, local fixture origin, or custom provider origin.
function resolveNewTabUrl(provider, openTabs = []) {
  const norm = normalizeProvider(provider);
  const cfg = PROVIDERS[norm] || PROVIDERS.gemini;
  const matching = (Array.isArray(openTabs) ? openTabs : [])
    .filter((t) => t && typeof t.url === 'string' && detectProviderFromUrl(t.url) === cfg.name)
    .slice()
    .sort((a, b) => {
      const aHuman = (a.id != null && !createdTabs.has(a.id)) ? 1 : 0;
      const bHuman = (b.id != null && !createdTabs.has(b.id)) ? 1 : 0;
      if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
      if (bHuman !== aHuman) return bHuman - aHuman;
      return (b.lastAccessed || 0) - (a.lastAccessed || 0);
    });

  if (cfg.name === 'gemini') {
    const httpsTabs = matching.filter((t) => /^https:\/\/gemini\.google\.com\//i.test(t.url.trim()));
    for (const t of httpsTabs) {
      const match = t.url.trim().match(/^https:\/\/gemini\.google\.com\/(u\/\d+\/)/i);
      if (match) {
        return 'https://gemini.google.com/' + match[1].toLowerCase() + 'app';
      }
    }
    if (httpsTabs.length > 0) {
      return PROVIDERS.gemini.defaultUrl;
    }
    const fixtureTab = matching.find((t) => /^http:\/\/(?:127\.0\.0\.1|localhost):8788(?:\/|$)/i.test(t.url.trim()));
    if (fixtureTab) {
      try {
        const u = new URL(fixtureTab.url.trim());
        const cleanPath = (u.pathname && u.pathname !== '/') ? u.pathname : '/app';
        return u.origin + cleanPath;
      } catch (_) {
        return fixtureTab.url.trim();
      }
    }
    return PROVIDERS.gemini.defaultUrl;
  }

  let defaultPath = '/';
  try {
    const defParsed = new URL(cfg.defaultUrl);
    defaultPath = defParsed.pathname || '/';
  } catch (_) { /* ignore */ }

  for (const t of matching) {
    try {
      const parsed = new URL(t.url.trim());
      if (parsed.protocol === 'https:') {
        return parsed.origin + defaultPath;
      }
    } catch (_) { /* ignore */ }
  }
  return cfg.defaultUrl;
}

async function injectIntoProviderTab(tabId) {
  try {
    if (chrome.scripting && chrome.scripting.executeScript) {
      // content.js is guarded by globalThis.__geminiBridgeInjected, so re-running it on a tab
      // that already has it is a cheap no-op. Otherwise this starts the always-on watcher now.
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    }
  } catch (_) {
    // Discarded tabs / pages still loading: the manifest content script (or a later event) handles them.
  }
}

async function isTabIdle(tabId) {
  if (tabId == null || busyTabs.has(tabId)) return false;
  const TIMEOUT_TOKEN = Symbol('idle-ping-timeout');
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT_TOKEN), 1200);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  try {
    let pong;
    try {
      pong = await Promise.race([
        chrome.tabs.sendMessage(tabId, {
          type: 'gb-cmd',
          id: 'idle-ping-' + Date.now(),
          cmd: 'ping',
          payload: {},
        }),
        timeoutPromise,
      ]);
    } catch (_) {
      await injectIntoProviderTab(tabId);
      pong = await Promise.race([
        chrome.tabs.sendMessage(tabId, {
          type: 'gb-cmd',
          id: 'idle-ping-retry-' + Date.now(),
          cmd: 'ping',
          payload: {},
        }),
        timeoutPromise,
      ]);
    }
    if (pong === TIMEOUT_TOKEN || !pong || typeof pong !== 'object') return false;
    if (pong.ok === false) return false;
    if (pong.ok && pong.data && pong.data.isGenerating === true) return false;
    if (pong.isGenerating === true) return false;
    return Boolean(pong.ok || typeof pong.isGenerating === 'boolean');
  } catch (_) {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function evictExcessPoolTabs({ excludeTabId = null } = {}) {
  const evicted = [];
  while (createdTabs.size > maxPoolTabs) {
    const candidates = [];
    for (const tid of createdTabs) {
      if (tid === excludeTabId || busyTabs.has(tid)) continue;
      const meta = tabMeta.get(tid);
      candidates.push({
        tid,
        lastUsedAt: meta && Number.isFinite(meta.lastUsedAt) ? meta.lastUsedAt : 0,
        lastUsedSeq: meta && Number.isFinite(meta.lastUsedSeq) ? meta.lastUsedSeq : 0,
      });
    }
    if (!candidates.length) break;
    candidates.sort((a, b) => (a.lastUsedAt - b.lastUsedAt) || (a.lastUsedSeq - b.lastUsedSeq));
    const victim = candidates[0].tid;
    cleanupRemovedTab(victim);
    try {
      await chrome.tabs.remove(victim);
    } catch (_) {
      // already gone
    }
    evicted.push(victim);
    log('evicted LRU background pool tab', victim, 'poolSize=' + createdTabs.size + '/' + maxPoolTabs);
  }
  if (evicted.length) {
    scheduleProvidersSync();
    emitSessionTabsEvent();
  }
  return evicted;
}

// Smart Non-Hijacking Tab Allocator:
// Protects human foreground/open tabs from "New Chat" resets or away-navigation,
// preserves /u/<N>/ Google multi-account paths, reuses idle pool tabs, and enforces LRU eviction.
async function acquireTabForAsk({
  provider = 'gemini',
  workerId = '',
  chatUrl = '',
  newChat = false,
  forceNewTab = false,
  isolateTab,
  markBusy = false,
} = {}) {
  const targetChatUrl = typeof chatUrl === 'string' ? chatUrl.trim() : '';
  const normProvider = normalizeProvider(provider, targetChatUrl);
  const wid = typeof workerId === 'string' ? workerId.trim() : '';
  const wantNewChat = Boolean(newChat);
  const wantForceNewTab = Boolean(forceNewTab);
  const wantIsolate = typeof isolateTab === 'boolean' ? isolateTab : Boolean(wantNewChat || wid);

  const openProviderTabs = await queryProviderTabs(normProvider);

  const finalize = async (tab, { created = false, navigated = false, prevUrl = '', freshTab = false } = {}) => {
    if (!tab || tab.id == null) {
      const label = (PROVIDERS[normProvider] && PROVIDERS[normProvider].label) || normProvider;
      throw new BridgeError('NO_PROVIDER_TAB', '未能分配 ' + label + ' 标签页', { provider: normProvider });
    }
    const tid = tab.id;
    if (created) createdTabs.add(tid);
    if (markBusy) {
      busyTabs.add(tid);
      syncBusyKeepalive();
    }
    if (wid) {
      bindWorkerToTab(wid, tid, normProvider);
      if (created) touchTabMeta(tid, { provider: normProvider, createdByUs: true, boundWorkerId: wid });
    } else {
      touchTabMeta(tid, {
        provider: normProvider,
        createdByUs: created || createdTabs.has(tid),
        lastUsedAt: Date.now(),
      });
    }
    if (created) {
      await evictExcessPoolTabs({ excludeTabId: tid });
      scheduleProvidersSync();
    }
    if (created || markBusy) {
      emitSessionTabsEvent();
    }
    return { tab, tabId: tid, created, navigated, prevUrl, freshTab };
  };

  // Mode A: Follow-up / Specific Conversation (!newChat && (chatUrl || bound workerId))
  if (!wantNewChat && !wantForceNewTab && (targetChatUrl || (wid && workerTabBindings.has(wid)))) {
    // 1) Reuse worker's already-bound tab if present, idle, and matching chatUrl
    if (wid && workerTabBindings.has(wid)) {
      const boundTid = workerTabBindings.get(wid);
      const boundTab = await safeGetTab(boundTid, openProviderTabs);
      if (!boundTab) {
        cleanupRemovedTab(boundTid);
      } else if (!busyTabs.has(boundTid) && (!targetChatUrl || urlMatchesChat(boundTab.url, targetChatUrl))) {
        const idleOk = createdTabs.has(boundTid) ? true : await isTabIdle(boundTid);
        if (idleOk && !busyTabs.has(boundTid)) {
          return finalize(boundTab, { created: false, navigated: false, freshTab: false });
        }
      }
    }

    // 2) If chatUrl is specified, find any idle open tab already on that exact conversation URL
    if (targetChatUrl) {
      const allOpen = await queryAllOpenTabs();
      const matchingChatTabs = (allOpen.length ? allOpen : openProviderTabs)
        .filter((t) => t && t.id != null && !busyTabs.has(t.id) && urlMatchesChat(t.url, targetChatUrl))
        .sort((a, b) => {
          const aOurs = createdTabs.has(a.id) ? 1 : 0;
          const bOurs = createdTabs.has(b.id) ? 1 : 0;
          if (bOurs !== aOurs) return bOurs - aOurs;
          if (Boolean(a.active) !== Boolean(b.active)) return a.active ? 1 : -1;
          return (b.lastAccessed || 0) - (a.lastAccessed || 0);
        });
      for (const candidate of matchingChatTabs) {
        if (!busyTabs.has(candidate.id) && await isTabIdle(candidate.id) && !busyTabs.has(candidate.id)) {
          return finalize(candidate, { created: false, navigated: false, freshTab: false });
        }
      }

      // 3) Navigate an idle extension-created pool tab for this provider (NEVER navigate a human-opened tab!)
      const poolCandidates = [];
      for (const tid of createdTabs) {
        if (busyTabs.has(tid)) continue;
        const meta = tabMeta.get(tid);
        poolCandidates.push({
          tid,
          sameWorker: Boolean(wid && meta && meta.boundWorkerId === wid),
          unbound: !(meta && meta.boundWorkerId),
          lastUsedAt: meta && Number.isFinite(meta.lastUsedAt) ? meta.lastUsedAt : 0,
          lastUsedSeq: meta && Number.isFinite(meta.lastUsedSeq) ? meta.lastUsedSeq : 0,
        });
      }
      poolCandidates.sort((a, b) => {
        if (a.sameWorker !== b.sameWorker) return a.sameWorker ? -1 : 1;
        if (a.unbound !== b.unbound) return a.unbound ? -1 : 1;
        return (a.lastUsedAt - b.lastUsedAt) || (a.lastUsedSeq - b.lastUsedSeq);
      });
      for (const cand of poolCandidates) {
        const poolTab = await safeGetTab(cand.tid, openProviderTabs);
        if (!poolTab) {
          cleanupRemovedTab(cand.tid);
          continue;
        }
        const meta = tabMeta.get(cand.tid);
        const tabProvider = detectProviderFromUrl(poolTab.url) || (meta && meta.provider);
        if (tabProvider !== normProvider) continue;
        if (!busyTabs.has(cand.tid) && await isTabIdle(cand.tid) && !busyTabs.has(cand.tid)) {
          const prevUrl = poolTab.url || '';
          const updated = await chrome.tabs.update(cand.tid, { url: targetChatUrl });
          log('navigated background pool tab', cand.tid, 'to', targetChatUrl);
          return finalize(updated || { ...poolTab, url: targetChatUrl }, {
            created: false,
            navigated: true,
            prevUrl,
            freshTab: false,
          });
        }
      }
    }

    // 4) Create a new background tab for chatUrl (or provider default inheriting /u/<N>/)
    const openUrl = targetChatUrl || resolveNewTabUrl(normProvider, openProviderTabs);
    const createdTab = await chrome.tabs.create({ url: openUrl, active: false });
    log('created background tab for conversation', createdTab && createdTab.id, openUrl);
    return finalize(createdTab, { created: true, navigated: false, freshTab: !targetChatUrl });
  }

  // Mode B: New Chat / New Worker Task (newChat === true or unbound worker)
  // 1) Unless forceNewTab === true, reuse an idle extension-created pool tab matching provider
  if (!wantForceNewTab) {
    const nowTs = Date.now();
    const poolCandidates = [];
    for (const tid of createdTabs) {
      if (busyTabs.has(tid)) continue;
      const meta = tabMeta.get(tid);
      const boundWorker = meta && meta.boundWorkerId;
      const sameWorker = Boolean(wid && boundWorker === wid);
      const boundToRecentOther = Boolean(
        boundWorker &&
        boundWorker !== wid &&
        (nowTs - ((meta && meta.lastUsedAt) || 0) < RECENT_WORKER_BINDING_MS),
      );
      if (boundToRecentOther && !(!wid && createdTabs.size >= maxPoolTabs)) {
        continue;
      }
      poolCandidates.push({
        tid,
        sameWorker,
        unbound: !boundWorker,
        lastUsedAt: meta && Number.isFinite(meta.lastUsedAt) ? meta.lastUsedAt : 0,
        lastUsedSeq: meta && Number.isFinite(meta.lastUsedSeq) ? meta.lastUsedSeq : 0,
      });
    }
    poolCandidates.sort((a, b) => {
      if (a.sameWorker !== b.sameWorker) return a.sameWorker ? -1 : 1;
      if (a.unbound !== b.unbound) return a.unbound ? -1 : 1;
      return (a.lastUsedAt - b.lastUsedAt) || (a.lastUsedSeq - b.lastUsedSeq);
    });
    for (const cand of poolCandidates) {
      const poolTab = await safeGetTab(cand.tid, openProviderTabs);
      if (!poolTab) {
        cleanupRemovedTab(cand.tid);
        continue;
      }
      const meta = tabMeta.get(cand.tid);
      const tabProvider = detectProviderFromUrl(poolTab.url) || (meta && meta.provider);
      if (tabProvider !== normProvider) continue;
      if (!busyTabs.has(cand.tid) && await isTabIdle(cand.tid) && !busyTabs.has(cand.tid)) {
        return finalize(poolTab, { created: false, navigated: false, freshTab: false });
      }
    }
  }

  // 2) Legacy non-isolated sync /ask (isolateTab === false, newChat: false, no chatUrl):
  // reuse an idle open provider tab (preferring background tabs before active foreground tabs).
  if (!wantForceNewTab && wantIsolate === false) {
    const idleCandidates = openProviderTabs
      .filter((t) => t && t.id != null && !busyTabs.has(t.id))
      .slice()
      .sort((a, b) => {
        const aOurs = createdTabs.has(a.id) ? 1 : 0;
        const bOurs = createdTabs.has(b.id) ? 1 : 0;
        if (bOurs !== aOurs) return bOurs - aOurs;
        if (Boolean(a.active) !== Boolean(b.active)) return a.active ? 1 : -1;
        const aHttps = typeof a.url === 'string' && a.url.startsWith('https://') ? 1 : 0;
        const bHttps = typeof b.url === 'string' && b.url.startsWith('https://') ? 1 : 0;
        if (bHttps !== aHttps) return bHttps - aHttps;
        return (b.lastAccessed || 0) - (a.lastAccessed || 0);
      });
    for (const candidate of idleCandidates) {
      if (!busyTabs.has(candidate.id) && await isTabIdle(candidate.id) && !busyTabs.has(candidate.id)) {
        return finalize(candidate, { created: false, navigated: false, freshTab: false });
      }
    }
  }

  // 3) Create a fresh background Worker Tab inheriting /u/<N>/ account or provider origin.
  // Never hijacks an active human foreground tab or a busy/generating tab.
  const newTabUrl = resolveNewTabUrl(normProvider, openProviderTabs);
  const createdTab = await chrome.tabs.create({ url: newTabUrl, active: false });
  log('created background worker tab', createdTab && createdTab.id, 'for', normProvider, newTabUrl);
  return finalize(createdTab, { created: true, navigated: false, freshTab: true });
}

async function waitForTabContentScript(
  tabId,
  { provider = 'gemini', readyTimeoutMs = 30000, navigated = false, prevUrl = '', chatUrl = '', created = false } = {},
) {
  const cfg = PROVIDERS[provider] || PROVIDERS.gemini;
  const providerLabel = cfg.label || provider;

  if (navigated) await sleep(350);

  const started = Date.now();
  let lastPingError = '';
  let ready = false;
  let injectionAttempts = 0;
  let lastInjectAt = 0;
  let injectionError = '';

  while (Date.now() - started < readyTimeoutMs) {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, {
        type: 'gb-cmd',
        id: 'ping-' + Date.now(),
        cmd: 'ping',
        payload: {},
      });
      if (pong && pong.ok) {
        if (!navigated) {
          ready = true;
          break;
        }
        const pongUrl = (pong.data && typeof pong.data.url === 'string') ? pong.data.url : '';
        const tabInfo = await safeGetTab(tabId);
        const tabComplete = !!(tabInfo && tabInfo.status === 'complete');
        const tabUrl = (tabInfo && typeof tabInfo.url === 'string') ? tabInfo.url : '';
        if (urlMatchesChat(pongUrl, chatUrl)) {
          ready = true;
          break;
        }
        if (tabComplete && (urlMatchesChat(tabUrl, chatUrl) || (pongUrl && pongUrl !== prevUrl && Date.now() - started >= 1500))) {
          ready = true;
          break;
        }
      }
    } catch (e) {
      lastPingError = String((e && e.message) || e);
    }

    if (!ready && injectionAttempts < 3 && Date.now() - started > 600 && Date.now() - lastInjectAt > 2000) {
      injectionAttempts += 1;
      lastInjectAt = Date.now();
      try {
        if (chrome.scripting && chrome.scripting.executeScript) {
          await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
          log('content script injected on demand into tab', tabId, 'attempt', injectionAttempts);
        } else {
          injectionError = 'chrome.scripting 不可用（缺少 scripting 权限？）';
        }
      } catch (e) {
        injectionError = String((e && e.message) || e);
      }
    }
    await sleep(300);
  }

  if (!ready) {
    let info = '';
    const t = await safeGetTab(tabId);
    if (t && t.url) info = ' 当前标签页: ' + t.url;
    throw new BridgeError(
      'CONTENT_SCRIPT_UNAVAILABLE',
      providerLabel + ' 页面尚未就绪（扩展脚本未注入该标签页）。请确认已登录 ' + providerLabel + '、标签页完成加载后重试，或加 --new-tab 让扩展新开一个后台标签页。' + info + (lastPingError ? ' [' + lastPingError + ']' : '') + (injectionError ? ' 按需注入失败: ' + injectionError : ''),
      { provider, tabId, created, injectionAttempts, injectionError: injectionError || undefined },
    );
  }
}

// Two-Stage Concurrent Ask Execution:
// Stage 1 (serialized per provider via providerLaunchChains): check/increment daily quota,
// enforce short staggered launch gap, allocate & ready background/target tab (busyTabs.add),
// dispatch ask, and release the launch gate immediately upon gb-ask-submitted (or <=8000ms fallback).
// Stage 2 (parallel across all busyTabs): await long-running generation response with 10s SW keepalive.
async function executeConcurrentAsk({ id, payload, provider, chatUrl, forceNewTab }) {
  const cfg = PROVIDERS[provider] || PROVIDERS.gemini;
  const providerLabel = cfg.label || provider;
  const readOnly = Boolean(payload && payload.readOnly);
  const workerId = (payload && typeof payload.workerId === 'string') ? payload.workerId.trim() : '';
  const newChat = Boolean(payload && payload.newChat === true);
  const isolateTab = (payload && typeof payload.isolateTab === 'boolean')
    ? payload.isolateTab
    : Boolean(newChat || workerId);

  let allocatedTabId = null;

  const stage1 = await enqueueProviderLaunch(provider, async () => {
    await enforceStage1LaunchPacing(provider);

    const allocated = await acquireTabForAsk({
      provider,
      workerId,
      chatUrl,
      newChat,
      forceNewTab,
      isolateTab,
      markBusy: true,
    });
    allocatedTabId = allocated.tabId;

    try {
      await waitForTabContentScript(allocated.tabId, {
        provider,
        readyTimeoutMs: 30000,
        navigated: allocated.navigated,
        prevUrl: allocated.prevUrl,
        chatUrl,
        created: allocated.created,
      });
    } catch (readyErr) {
      busyTabs.delete(allocated.tabId);
      syncBusyKeepalive();
      emitSessionTabsEvent();
      throw readyErr;
    }

    refreshDailyCounter();
    dailyAsks += 1;
    lastLaunchAt.set(provider, Date.now());
    persistQuotaState().catch(() => {});

    const askPayload = {
      ...(payload || {}),
      readOnly,
      ...(allocated.freshTab ? { _freshTab: true } : {}),
    };

    let releaseGate;
    const submittedGate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    let safetyTimer = null;
    let gateReleased = false;
    const triggerGateRelease = () => {
      if (gateReleased) return;
      gateReleased = true;
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      pendingSubmitSignals.delete(id);
      releaseGate();
    };

    pendingSubmitSignals.set(id, triggerGateRelease);
    safetyTimer = setTimeout(triggerGateRelease, LAUNCH_GATE_SAFETY_TIMEOUT_MS);
    if (safetyTimer && typeof safetyTimer.unref === 'function') {
      safetyTimer.unref();
    }

    const sendAskMessage = () => chrome.tabs.sendMessage(allocated.tabId, {
      type: 'gb-cmd',
      id,
      cmd: 'ask',
      payload: askPayload,
    });
    const askResponsePromise = Promise.resolve().then(async () => {
      try {
        return await sendAskMessage();
      } catch (sendErr) {
        const msgText = String((sendErr && sendErr.message) || sendErr);
        if (!/receiving end does not exist|could not establish connection/i.test(msgText)) {
          throw sendErr;
        }
        await injectIntoProviderTab(allocated.tabId);
        await sleep(200);
        return await sendAskMessage();
      }
    });
    // Attach immediate handlers so gate releases if ask settles fast and V8 never sees an unhandled rejection.
    askResponsePromise.then(triggerGateRelease, triggerGateRelease);

    await submittedGate;
    return {
      tabId: allocated.tabId,
      askResponsePromise,
    };
  });

  const tabId = stage1.tabId;
  try {
    let resp;
    try {
      resp = await stage1.askResponsePromise;
    } catch (e) {
      throw new BridgeError(
        'TAB_MESSAGE_FAILED',
        '与 ' + providerLabel + ' 页面通信失败: ' + String((e && e.message) || e),
        { provider, tabId },
      );
    }
    if (!resp) {
      throw new BridgeError(
        'EMPTY_RESPONSE',
        providerLabel + ' 页面未返回结果（标签页可能在生成期间被刷新或关闭）',
        { provider, tabId },
      );
    }
    if (resp.ok) {
      if (workerId) {
        bindWorkerToTab(workerId, tabId, provider);
      } else {
        touchTabMeta(tabId, { provider, lastUsedAt: Date.now() });
      }
      return resp.data;
    }
    const info = resp.error || {};
    throw new BridgeError(info.code || 'PAGE_ERROR', info.message || (providerLabel + ' 页面返回错误'), info.data);
  } finally {
    pendingSubmitSignals.delete(id);
    if (tabId != null) {
      busyTabs.delete(tabId);
      touchTabMeta(tabId, { provider, lastUsedAt: Date.now() });
    } else if (allocatedTabId != null) {
      busyTabs.delete(allocatedTabId);
    }
    syncBusyKeepalive();
    lastAskFinishedAt = Date.now();
    await persistQuotaState();
    emitSessionTabsEvent();
  }
}

async function findTabByUrl(targetUrl) {
  const all = await queryAllOpenTabs();
  const matches = all.filter((t) => t && t.id != null && urlMatchesChat(t.url, targetUrl));
  if (!matches.length) return null;
  const active = matches.find((t) => t.active);
  if (active) return active;
  matches.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return matches[0];
}

async function findProviderTab(provider = 'gemini') {
  const tabs = await queryProviderTabs(provider);
  if (!tabs.length) return null;
  const active = tabs.find((t) => t.active);
  if (active) return active;
  tabs.sort((a, b) => {
    const aHttps = typeof a.url === 'string' && a.url.startsWith('https://') ? 1 : 0;
    const bHttps = typeof b.url === 'string' && b.url.startsWith('https://') ? 1 : 0;
    if (bHttps !== aHttps) return bHttps - aHttps;
    return (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });
  return tabs[0];
}

// Ensure content.js exists in EVERY open supported provider tab across all 6 providers,
// including tabs opened before the extension was loaded or reloaded.
async function ensureAllProviderTabsInjected() {
  try {
    const tabs = await chrome.tabs.query({ url: ALL_PROVIDER_PATTERNS });
    if (Array.isArray(tabs)) {
      for (const tab of tabs) {
        if (tab && tab.id != null) await injectIntoProviderTab(tab.id);
      }
      if (tabs.length) log('ensured content script in', tabs.length, 'open provider tab(s)');
    }
  } catch (e) {
    log('ensureAllProviderTabsInjected failed', e);
  }
}

// Non-ask tab runner (used for read-only probe and explicit user clickPermission; never hijacks human tabs).
async function runOnTab(message, { provider = 'gemini', createIfMissing, readyTimeoutMs, forceNewTab, chatUrl = '' }) {
  const cfg = PROVIDERS[provider] || PROVIDERS.gemini;
  const providerLabel = cfg.label || provider;
  const openProviderTabs = await queryProviderTabs(provider);
  let tab = null;
  let created = false;

  if (chatUrl && !forceNewTab) {
    tab = await findTabByUrl(chatUrl);
  }
  if (!tab && !forceNewTab && !chatUrl) {
    tab = await findProviderTab(provider);
  }
  if (!tab && createIfMissing) {
    const targetUrl = chatUrl || resolveNewTabUrl(provider, openProviderTabs);
    tab = await chrome.tabs.create({ url: targetUrl, active: false });
    created = true;
    if (tab && tab.id != null) {
      createdTabs.add(tab.id);
      touchTabMeta(tab.id, { provider, createdByUs: true });
      await evictExcessPoolTabs({ excludeTabId: tab.id });
    }
    log('created background', provider, 'tab', tab && tab.id, targetUrl);
    scheduleProvidersSync();
    emitSessionTabsEvent();
  }
  if (!tab || tab.id == null) {
    throw new BridgeError('NO_PROVIDER_TAB', '未找到 ' + providerLabel + ' 标签页', { provider });
  }
  const tabId = tab.id;

  await waitForTabContentScript(tabId, {
    provider,
    readyTimeoutMs,
    navigated: false,
    prevUrl: '',
    chatUrl,
    created,
  });

  let resp;
  try {
    resp = await chrome.tabs.sendMessage(tabId, {
      type: 'gb-cmd',
      id: message.id,
      cmd: message.cmd,
      payload: message.payload,
    });
  } catch (e) {
    throw new BridgeError('TAB_MESSAGE_FAILED', '与 ' + providerLabel + ' 页面通信失败: ' + String((e && e.message) || e), { provider });
  }
  if (!resp) throw new BridgeError('EMPTY_RESPONSE', providerLabel + ' 页面未返回结果（标签页可能在生成期间被刷新或关闭）', { provider });
  if (resp.ok) return resp.data;
  const info = resp.error || {};
  throw new BridgeError(info.code || 'PAGE_ERROR', info.message || (providerLabel + ' 页面返回错误'), info.data);
}

// ---------- runtime messaging (two-stage launch signal + progress telemetry + popup UI) ----------
if (chrome.runtime && chrome.runtime.onMessage && typeof chrome.runtime.onMessage.addListener === 'function') {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'gb-ask-submitted') {
      if (msg.cmdId && pendingSubmitSignals.has(msg.cmdId)) {
        const release = pendingSubmitSignals.get(msg.cmdId);
        if (typeof release === 'function') release();
      }
      if (typeof sendResponse === 'function') sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'gb-task-progress') {
      if (msg.cmdId && isOpen()) {
        reply({
          type: 'event',
          event: 'task.progress',
          id: msg.cmdId,
          sessionId,
          data: {
            phase: typeof msg.phase === 'string' && msg.phase ? msg.phase : 'generating',
            textLen: Number.isFinite(msg.textLen) ? msg.textLen : 0,
            partialText: typeof msg.partialText === 'string' ? msg.partialText.slice(-1500) : '',
            thoughtSummary: typeof msg.thoughtSummary === 'string' ? msg.thoughtSummary : '',
            elapsedMs: Number.isFinite(msg.elapsedMs) ? msg.elapsedMs : 0,
            provider: typeof msg.provider === 'string' && msg.provider ? msg.provider : 'gemini',
          },
        });
      }
      if (typeof sendResponse === 'function') sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'gb-popup-status') {
      refreshDailyCounter();
      const buildStatus = (availableProviders) => ({
        connected: isOpen(),
        sessionId,
        relayUrl,
        lastError,
        dailyAsks,
        dailyLimit: pacingDailyLimit,
        minIntervalMs: pacingMinIntervalMs,
        jitterMs: pacingJitterMs,
        availableProviders,
        supportedProviders: PROVIDER_NAMES,
        tabPool: true,
        maxPoolTabs,
        busyTabCount: busyTabs.size,
        managedTabCount: createdTabs.size,
      });
      computeAvailableProviders()
        .then((availableProviders) => sendResponse(buildStatus(availableProviders)))
        .catch(() => sendResponse(buildStatus(cachedAvailableProviders)));
      return true;
    }
    if (msg.type === 'gb-close-idle-tabs') {
      closeManagedTabs({ force: Boolean(msg.force === true) })
        .then((res) => sendResponse({ ok: true, ...res }))
        .catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    if (msg.type === 'gb-reconnect') {
      reconnectDelayMs = 500;
      connect();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'gb-set-relay') {
      const rawUrl = String(msg.relayUrl || '').trim();
      const manual = Boolean(rawUrl);
      const rawToken = String(msg.relayToken || '');
      const tokenProvided = rawToken.length > 0;
      Promise.all([loadRelayDefaults(), Promise.resolve(manual ? rawUrl : null)])
        .then(async ([defaults, manualUrl]) => {
          const url = manualUrl || defaults.relayUrl;
          const effectiveToken = tokenProvided ? rawToken : (defaults.relayToken || '');
          if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === 'function') {
            await chrome.storage.local.set({
              relayUrl: url,
              relayToken: tokenProvided ? rawToken : '',
              relayTokenManual: tokenProvided,
              relayUrlManual: manual,
            });
          }
          connectEpoch += 1;
          relayUrl = url;
          relayUrlManual = manual;
          relayToken = effectiveToken;
          relayTokenManual = tokenProvided;
          consecutiveFailures = 0;
          if (socket) {
            const old = socket;
            socket = null;
            try { old.close(); } catch (_) { /* ignore */ }
          }
          reconnectDelayMs = 500;
          connect();
          sendResponse({ ok: true, relayUrl: url, relayUrlManual: manual });
        })
        .catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
  });
}

// ---------- lifecycle / keepalive ----------
try {
  if (chrome.alarms && typeof chrome.alarms.create === 'function') {
    chrome.alarms.create('gb-keepalive', { periodInMinutes: 0.5 });
  }
} catch (e) { log('alarms.create failed', e); }

if (chrome.alarms && chrome.alarms.onAlarm && typeof chrome.alarms.onAlarm.addListener === 'function') {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === 'gb-keepalive') connect();
  });
}
if (chrome.tabs && chrome.tabs.onCreated && typeof chrome.tabs.onCreated.addListener === 'function') {
  chrome.tabs.onCreated.addListener(() => {
    scheduleProvidersSync();
  });
}
if (chrome.tabs && chrome.tabs.onRemoved && typeof chrome.tabs.onRemoved.addListener === 'function') {
  chrome.tabs.onRemoved.addListener((tabId) => {
    cleanupRemovedTab(tabId);
    scheduleProvidersSync();
  });
}
if (chrome.tabs && chrome.tabs.onReplaced && typeof chrome.tabs.onReplaced.addListener === 'function') {
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    if (removedTabId != null) cleanupRemovedTab(removedTabId);
    scheduleProvidersSync();
  });
}
if (chrome.tabs && chrome.tabs.onUpdated && typeof chrome.tabs.onUpdated.addListener === 'function') {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo && (changeInfo.url || changeInfo.status === 'complete')) {
      scheduleProvidersSync();
    }
    if (changeInfo && changeInfo.status === 'complete' && tab && isSupportedProviderUrl(tab.url)) {
      injectIntoProviderTab(tabId);
    }
  });
}
if (chrome.runtime && chrome.runtime.onInstalled && typeof chrome.runtime.onInstalled.addListener === 'function') {
  chrome.runtime.onInstalled.addListener(() => { ensureInitialized().then(connect); ensureAllProviderTabsInjected(); });
}
if (chrome.runtime && chrome.runtime.onStartup && typeof chrome.runtime.onStartup.addListener === 'function') {
  chrome.runtime.onStartup.addListener(() => { ensureInitialized().then(connect); ensureAllProviderTabsInjected(); });
}

globalThis.__gbTabPool = {
  createdTabs,
  tabMeta,
  workerTabBindings,
  busyTabs,
  providerLaunchChains,
  lastLaunchAt,
  pendingSubmitSignals,
  getMaxPoolTabs: () => maxPoolTabs,
  setMaxPoolTabs: updateMaxPoolTabs,
  resolveNewTabUrl,
  isTabIdle,
  acquireTabForAsk,
  evictExcessPoolTabs,
  getPoolStatus,
  closeManagedTabs,
};

ensureInitialized().then(connect);
ensureAllProviderTabsInjected();
