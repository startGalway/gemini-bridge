'use strict';

// Gemini Bridge - MV3 service worker (works in Edge and Chrome).
// Maintains a WebSocket to the local relay (ws://127.0.0.1:8765/ws) with persistent
// multi-session identity, multi-provider tab discovery, and real-time progress forwarding.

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
let providersSyncTimer = null;
let initPromise = null;
const createdTabs = new Set();

// Global serial lock + rate limiting / daily quota (persisted in chrome.storage.local).
let globalLockChain = Promise.resolve();
let pacingMinIntervalMs = DEFAULT_MIN_INTERVAL_MS;
let pacingJitterMs = DEFAULT_JITTER_MS;
let pacingDailyLimit = DEFAULT_DAILY_LIMIT;
let lastAskFinishedAt = 0;
let dailyDate = localDateKey();
let dailyAsks = 0;

function enqueueGlobal(fn) {
  const run = globalLockChain.then(fn);
  globalLockChain = run.then(() => undefined, () => undefined);
  return run;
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
    await chrome.storage.local.set({ dailyDate, dailyAsks, lastAskFinishedAt });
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
  for (const t of tabs) {
    if (!t || typeof t.url !== 'string') continue;
    const p = detectProviderFromUrl(t.url);
    if (p) found.add(p);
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
}

async function loadSettings() {
  try {
    const [saved, defaults] = await Promise.all([
      chrome.storage.local.get([
        'sessionId',
        'relayUrl',
        'relayToken',
        'relayTokenManual',
        'relayUrlManual',
        'dailyDate',
        'dailyAsks',
        'lastAskFinishedAt',
      ]),
      loadRelayDefaults(),
    ]);

    if (isValidSessionId(saved.sessionId)) {
      sessionId = saved.sessionId.trim();
    } else if (!isValidSessionId(sessionId)) {
      sessionId = generateSessionId();
      await chrome.storage.local.set({ sessionId });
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
    chrome.action.setBadgeText({ text: on ? 'ON' : '' });
    if (on) chrome.action.setBadgeBackgroundColor({ color: '#1a7f37' });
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
          if (!relayUrlManual) {
            chrome.storage.local.set({ relayUrl: discovered, relayUrlManual: false }).catch(() => {});
          }
        }
      } catch (e) {
        log('discoverRelayUrl failed', e);
      }
    }
    if (epoch !== connectEpoch) return;
    connect();
  }, delay);
}

function connect() {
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
    setBadge(true);
    const initialProviders = Array.isArray(cachedAvailableProviders) ? cachedAvailableProviders : [];
    lastAnnouncedProvidersKey = initialProviders.join(',');
    try {
      s.send(JSON.stringify({
        type: 'hello',
        role: 'extension',
        version: chrome.runtime.getManifest().version,
        ua: navigator.userAgent,
        sessionId,
        availableProviders: initialProviders,
      }));
    } catch (_) { /* ignore */ }
    log('connected to relay', relayUrl, 'sessionId=' + sessionId);
    // Refresh open provider tabs right after handshake in case tabs changed while disconnected.
    syncAvailableProviders().catch(() => {});
  };

  s.onmessage = (ev) => {
    if (socket !== s) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'welcome' && msg.pacing && typeof msg.pacing === 'object') {
      if (Number.isFinite(msg.pacing.minIntervalMs) && msg.pacing.minIntervalMs >= 0) pacingMinIntervalMs = msg.pacing.minIntervalMs;
      if (Number.isFinite(msg.pacing.jitterMs) && msg.pacing.jitterMs >= 0) pacingJitterMs = msg.pacing.jitterMs;
      if (Number.isFinite(msg.pacing.dailyLimit) && msg.pacing.dailyLimit >= 0) pacingDailyLimit = msg.pacing.dailyLimit;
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

async function enforceAskGuard() {
  refreshDailyCounter();
  if (pacingDailyLimit > 0 && dailyAsks >= pacingDailyLimit) {
    throw new BridgeError(
      'DAILY_LIMIT_EXCEEDED',
      `已达到今日调用上限（${dailyAsks}/${pacingDailyLimit}），请明日再试或调整 GB_DAILY_LIMIT`,
      { dailyDate, dailyAsks, dailyLimit: pacingDailyLimit },
    );
  }
  if (lastAskFinishedAt > 0 && (pacingMinIntervalMs > 0 || pacingJitterMs > 0)) {
    const gap = pacingMinIntervalMs + (pacingJitterMs > 0 ? randInt(0, pacingJitterMs) : 0);
    const wait = lastAskFinishedAt + gap - Date.now();
    if (wait > 0) {
      log('rate-limit cooldown waiting', wait, 'ms');
      await sleep(wait);
    }
  }
}

async function onCommand(msg) {
  const { id, cmd, payload } = msg;
  if (!id) return;
  try {
    let data;
    const forceNewTab = !!(payload && payload.newTab);
    const chatUrl = (payload && typeof payload.chatUrl === 'string') ? payload.chatUrl.trim() : '';
    const provider = normalizeProvider(payload && payload.provider, chatUrl);
    if (cmd === 'ping') {
      const availableProviders = await computeAvailableProviders();
      data = {
        pong: true,
        t: Date.now(),
        version: chrome.runtime.getManifest().version,
        sessionId,
        providers: PROVIDER_NAMES,
        availableProviders,
      };
    } else if (cmd === 'probe') {
      data = await enqueueGlobal(() => runOnTab({ id, cmd, payload: payload || {} }, { provider, createIfMissing: true, readyTimeoutMs: 25000, forceNewTab, chatUrl }));
    } else if (cmd === 'ask') {
      data = await enqueueGlobal(async () => {
        await enforceAskGuard();
        try {
          return await runOnTab({ id, cmd, payload: payload || {} }, { provider, createIfMissing: true, readyTimeoutMs: 30000, forceNewTab, chatUrl });
        } finally {
          refreshDailyCounter();
          dailyAsks += 1;
          lastAskFinishedAt = Date.now();
          await persistQuotaState();
        }
      });
    } else if (cmd === 'clickPermission') {
      // Explicit, user-confirmed click on a permission-prompt button in the current provider tab.
      // Never creates or switches tabs; serialized with other commands via the global lock.
      data = await enqueueGlobal(() => runOnTab({ id, cmd, payload: payload || {} }, { provider, createIfMissing: false, readyTimeoutMs: 25000, forceNewTab: false }));
    } else if (cmd === 'closeOurs') {
      data = await enqueueGlobal(async () => {
        // Close only the background tabs this extension opened itself.
        let closed = 0;
        for (const tid of Array.from(createdTabs)) {
          createdTabs.delete(tid);
          try { await chrome.tabs.remove(tid); closed++; } catch (_) { /* already gone */ }
        }
        scheduleProvidersSync();
        return { closed };
      });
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

async function findTabByUrl(targetUrl) {
  let all = [];
  try {
    all = await chrome.tabs.query({});
  } catch (_) {
    all = [];
  }
  const matches = all.filter((t) => t && t.id != null && urlMatchesChat(t.url, targetUrl));
  if (!matches.length) return null;
  const active = matches.find((t) => t.active);
  if (active) return active;
  matches.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return matches[0];
}

async function findProviderTab(provider = 'gemini') {
  const cfg = PROVIDERS[provider] || PROVIDERS.gemini;
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: cfg.urlPatterns });
  } catch (e) {
    try {
      const all = await chrome.tabs.query({});
      tabs = all.filter((t) => typeof t.url === 'string' && detectProviderFromUrl(t.url) === cfg.name);
    } catch (_) { tabs = []; }
  }
  if (!tabs.length) return null;
  const active = tabs.find((t) => t.active);
  if (active) return active;
  // Prefer real HTTPS provider tabs over local fixture tabs when both exist and neither is active.
  tabs.sort((a, b) => {
    const aHttps = typeof a.url === 'string' && a.url.startsWith('https://') ? 1 : 0;
    const bHttps = typeof b.url === 'string' && b.url.startsWith('https://') ? 1 : 0;
    if (bHttps !== aHttps) return bHttps - aHttps;
    return (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });
  return tabs[0];
}

async function injectIntoProviderTab(tabId) {
  try {
    if (chrome.scripting && chrome.scripting.executeScript) {
      // content.js is guarded by globalThis.__geminiBridgeInjected, so re-running it on a tab
      // that already has it is a cheap no-op. Otherwise this starts the always-on watcher now.
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    }
  } catch (e) {
    // Discarded tabs / pages still loading: the manifest content script (or a later event) handles them.
  }
}

// Ensure content.js exists in EVERY open supported provider tab across all 6 providers,
// including tabs opened before the extension was loaded or reloaded.
async function ensureAllProviderTabsInjected() {
  try {
    const tabs = await chrome.tabs.query({ url: ALL_PROVIDER_PATTERNS });
    for (const tab of tabs) {
      if (tab && tab.id != null) await injectIntoProviderTab(tab.id);
    }
    if (tabs.length) log('ensured content script in', tabs.length, 'open provider tab(s)');
  } catch (e) {
    log('ensureAllProviderTabsInjected failed', e);
  }
}

async function runOnTab(message, { provider = 'gemini', createIfMissing, readyTimeoutMs, forceNewTab, chatUrl = '' }) {
  const cfg = PROVIDERS[provider] || PROVIDERS.gemini;
  const providerLabel = cfg.label || provider;
  let tab = null;
  let created = false;
  let navigated = false;
  let prevUrl = '';
  if (chatUrl) {
    if (!forceNewTab) {
      tab = await findTabByUrl(chatUrl);
    }
    if (!tab && !forceNewTab) {
      const existingTab = await findProviderTab(provider);
      if (existingTab && existingTab.id != null) {
        prevUrl = existingTab.url || '';
        const updated = await chrome.tabs.update(existingTab.id, { url: chatUrl });
        tab = updated || existingTab;
        navigated = true;
        log('navigated', provider, 'tab', tab.id, 'to', chatUrl);
      }
    }
    if (!tab && createIfMissing) {
      tab = await chrome.tabs.create({ url: chatUrl, active: false });
      created = true;
      if (tab && tab.id != null) createdTabs.add(tab.id);
      log('created background tab for chatUrl', tab.id, chatUrl);
      scheduleProvidersSync();
    }
  } else {
    tab = forceNewTab ? null : await findProviderTab(provider);
    if (!tab && createIfMissing) {
      tab = await chrome.tabs.create({ url: cfg.defaultUrl, active: false });
      created = true;
      if (tab && tab.id != null) createdTabs.add(tab.id);
      log('created background', provider, 'tab', tab.id);
      scheduleProvidersSync();
    }
  }
  if (!tab || !tab.id) throw new BridgeError('NO_PROVIDER_TAB', '未找到 ' + providerLabel + ' 标签页', { provider });
  const tabId = tab.id;

  // Brief wait after chrome.tabs.update so navigation can begin before we ping.
  if (navigated) await sleep(350);

  // Wait until the content script in the tab answers a cheap ping. Tabs that were opened
  // before the extension was loaded/reloaded have no content script yet: inject content.js
  // on demand with chrome.scripting (no page reload, so existing page state / dialogs stay intact).
  const started = Date.now();
  let lastPingError = '';
  let ready = false;
  let injectionAttempts = 0;
  let lastInjectAt = 0;
  let injectionError = '';
  while (Date.now() - started < readyTimeoutMs) {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, { type: 'gb-cmd', id: 'ping-' + Date.now(), cmd: 'ping', payload: {} });
      if (pong && pong.ok) {
        if (!navigated) {
          ready = true;
          break;
        }
        const pongUrl = (pong.data && typeof pong.data.url === 'string') ? pong.data.url : '';
        let tabInfo = null;
        try { tabInfo = await chrome.tabs.get(tabId); } catch (_) { /* ignore */ }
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
    try {
      const t = await chrome.tabs.get(tabId);
      if (t && t.url) info = ' 当前标签页: ' + t.url;
    } catch (_) { /* ignore */ }
    throw new BridgeError(
      'CONTENT_SCRIPT_UNAVAILABLE',
      providerLabel + ' 页面尚未就绪（扩展脚本未注入该标签页）。请确认已登录 ' + providerLabel + '、标签页完成加载后重试，或加 --new-tab 让扩展新开一个后台标签页。' + info + (lastPingError ? ' [' + lastPingError + ']' : '') + (injectionError ? ' 按需注入失败: ' + injectionError : ''),
      { provider, tabId, created, injectionAttempts, injectionError: injectionError || undefined },
    );
  }

  let resp;
  try {
    resp = await chrome.tabs.sendMessage(tabId, { type: 'gb-cmd', id: message.id, cmd: message.cmd, payload: message.payload });
  } catch (e) {
    throw new BridgeError('TAB_MESSAGE_FAILED', '与 ' + providerLabel + ' 页面通信失败: ' + String((e && e.message) || e), { provider });
  }
  if (!resp) throw new BridgeError('EMPTY_RESPONSE', providerLabel + ' 页面未返回结果（标签页可能在生成期间被刷新或关闭）', { provider });
  if (resp.ok) return resp.data;
  const info = resp.error || {};
  throw new BridgeError(info.code || 'PAGE_ERROR', info.message || (providerLabel + ' 页面返回错误'), info.data);
}

// ---------- runtime messaging (progress telemetry + popup UI) ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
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
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === 'gb-popup-status') {
    refreshDailyCounter();
    computeAvailableProviders()
      .then((availableProviders) => {
        sendResponse({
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
        });
      })
      .catch(() => {
        sendResponse({
          connected: isOpen(),
          sessionId,
          relayUrl,
          lastError,
          dailyAsks,
          dailyLimit: pacingDailyLimit,
          minIntervalMs: pacingMinIntervalMs,
          jitterMs: pacingJitterMs,
          availableProviders: cachedAvailableProviders,
          supportedProviders: PROVIDER_NAMES,
        });
      });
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
        await chrome.storage.local.set({
          relayUrl: url,
          relayToken: tokenProvided ? rawToken : '',
          relayTokenManual: tokenProvided,
          relayUrlManual: manual,
        });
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

// ---------- lifecycle / keepalive ----------
try {
  chrome.alarms.create('gb-keepalive', { periodInMinutes: 0.5 });
} catch (e) { log('alarms.create failed', e); }

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'gb-keepalive') connect();
});
chrome.tabs.onCreated.addListener(() => {
  scheduleProvidersSync();
});
chrome.tabs.onRemoved.addListener((tabId) => {
  createdTabs.delete(tabId);
  scheduleProvidersSync();
});
chrome.tabs.onReplaced.addListener(() => {
  scheduleProvidersSync();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo && (changeInfo.url || changeInfo.status === 'complete')) {
    scheduleProvidersSync();
  }
  if (changeInfo && changeInfo.status === 'complete' && tab && isSupportedProviderUrl(tab.url)) {
    injectIntoProviderTab(tabId);
  }
});
chrome.runtime.onInstalled.addListener(() => { ensureInitialized().then(connect); ensureAllProviderTabsInjected(); });
chrome.runtime.onStartup.addListener(() => { ensureInitialized().then(connect); ensureAllProviderTabsInjected(); });

ensureInitialized().then(connect);
ensureAllProviderTabsInjected();
