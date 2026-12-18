'use strict';

const $ = (id) => document.getElementById(id);
const dot = $('dot');
const statusText = $('statusText');
const sessionBadge = $('sessionBadge');
const providersBox = $('providers');
const relayUrlInput = $('relayUrl');
const relayTokenInput = $('relayToken');
const quota = $('quota');
const poolInfo = $('poolInfo');
const cleanIdleBtn = $('cleanIdleTabs');
const msg = $('msg');

const PROVIDER_LABELS = {
  gemini: 'Gemini',
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  grok: 'Grok',
};

function renderProviders(supported, available) {
  if (!providersBox) return;
  const list = Array.isArray(supported) && supported.length
    ? supported
    : Object.keys(PROVIDER_LABELS);
  const openSet = new Set(Array.isArray(available) ? available : []);
  providersBox.textContent = '';
  for (const key of list) {
    const pill = document.createElement('span');
    const isActive = openSet.has(key);
    pill.className = 'pill' + (isActive ? ' active' : '');
    pill.textContent = (PROVIDER_LABELS[key] || key) + (isActive ? ' ●' : '');
    pill.title = isActive ? '当前浏览器已打开 ' + (PROVIDER_LABELS[key] || key) + ' 标签页' : '未打开标签页（任务按需后台创建）';
    providersBox.appendChild(pill);
  }
}

function renderPool(st) {
  if (!poolInfo) return;
  const busy = Number.isFinite(st && st.busyTabCount) ? st.busyTabCount : 0;
  const managed = Number.isFinite(st && st.managedTabCount) ? st.managedTabCount : 0;
  const cap = Number.isFinite(st && st.maxPoolTabs) ? st.maxPoolTabs : 6;
  const idleManaged = Math.max(0, managed - busy);
  poolInfo.textContent = 'Worker 标签页: 活跃 ' + busy + ' · 托管 ' + managed + ' / ' + cap;
  poolInfo.title = '当前正在并发生成的标签页: ' + busy + '，扩展后台托管标签页: ' + managed + '（上限 ' + cap + '）';
  if (cleanIdleBtn) {
    cleanIdleBtn.disabled = idleManaged === 0;
    cleanIdleBtn.title = idleManaged > 0
      ? '关闭 ' + idleManaged + ' 个空闲的扩展后台标签页（不会影响正在生成的任务与您的前台标签页）'
      : '当前没有可清理的空闲扩展后台标签页';
  }
}

function render(st) {
  dot.className = 'dot ' + (st && st.connected ? 'on' : 'off');
  statusText.textContent = st && st.connected ? '已连接本地中继' : '未连接本地中继';
  if (sessionBadge && st && typeof st.sessionId === 'string' && st.sessionId) {
    sessionBadge.textContent = st.sessionId.length > 15 ? st.sessionId.slice(0, 15) : st.sessionId;
    sessionBadge.title = 'Session ID: ' + st.sessionId;
  }
  renderProviders(st && st.supportedProviders, st && st.availableProviders);
  renderPool(st);
  if (st && typeof st.dailyAsks === 'number') {
    const limitText = st.dailyLimit > 0 ? st.dailyAsks + ' / ' + st.dailyLimit : st.dailyAsks + '（不限）';
    const gapText = st.minIntervalMs > 0
      ? ' · 错峰 ' + Math.round(Math.min(st.minIntervalMs, 4000) / 1000) + '~' + Math.round((Math.min(st.minIntervalMs, 4000) + Math.min(st.jitterMs || 0, 2000)) / 1000) + 's'
      : '';
    quota.textContent = '今日提问: ' + limitText + gapText;
  }
  if (st && !st.connected && st.lastError) msg.textContent = st.lastError;
}

function refresh() {
  chrome.runtime.sendMessage({ type: 'gb-popup-status' }, (st) => {
    if (chrome.runtime.lastError || !st) { render({ connected: false }); return; }
    render(st);
    if (st.relayUrl && document.activeElement !== relayUrlInput && !relayUrlInput.value) {
      relayUrlInput.value = st.relayUrl;
    }
  });
}

// Prefill saved values (token is write-only in this UI: never rendered back).
chrome.storage.local.get(['relayUrl']).then((saved) => {
  if (saved && typeof saved.relayUrl === 'string' && !relayUrlInput.value) relayUrlInput.value = saved.relayUrl;
  refresh();
});

if (cleanIdleBtn) {
  cleanIdleBtn.addEventListener('click', () => {
    cleanIdleBtn.disabled = true;
    msg.textContent = '正在清理空闲后台标签页…';
    chrome.runtime.sendMessage({ type: 'gb-close-idle-tabs' }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        msg.textContent = '清理失败';
        setTimeout(refresh, 400);
        return;
      }
      const closed = Number(res.closed) || 0;
      const skipped = Number(res.skippedBusy) || 0;
      msg.textContent = closed > 0
        ? '已清理 ' + closed + ' 个空闲后台标签页' + (skipped > 0 ? '（保留 ' + skipped + ' 个运行中标签页）' : '')
        : '当前没有可清理的空闲后台标签页';
      refresh();
    });
  });
}

$('save').addEventListener('click', () => {
  msg.textContent = '已保存，正在重连…';
  chrome.runtime.sendMessage({
    type: 'gb-set-relay',
    relayUrl: relayUrlInput.value.trim(),
    relayToken: relayTokenInput.value,
  }, (res) => {
    if (chrome.runtime.lastError || !res || !res.ok) { msg.textContent = '保存失败'; return; }
    relayTokenInput.value = '';
    if (res.relayUrl) relayUrlInput.value = res.relayUrl;
    msg.textContent = '已保存，等待中继握手…';
    setTimeout(refresh, 800);
  });
});

$('retry').addEventListener('click', () => {
  msg.textContent = '正在重连…';
  chrome.runtime.sendMessage({ type: 'gb-reconnect' }, () => setTimeout(refresh, 800));
});

setInterval(refresh, 1500);
