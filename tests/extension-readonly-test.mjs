import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const bgSource = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

// ---------------------------------------------------------------------------
// Minimal DOM mock supporting the selectors/traversal used by content.js
// ---------------------------------------------------------------------------
function makeClassList(el) {
  const getClasses = () => String(el.className || '').trim().split(/\s+/).filter(Boolean);
  return {
    contains: (cls) => getClasses().includes(cls),
    add: (cls) => {
      const s = new Set(getClasses());
      s.add(cls);
      el.className = Array.from(s).join(' ');
    },
  };
}

function matchesSimpleSelector(el, rawSel) {
  if (!el || el.nodeType !== 1) return false;
  const sel = rawSel.trim();
  if (!sel) return false;

  // Support simple descendant chains: "a b"
  const parts = sel.split(/\s+/);
  if (parts.length > 1) {
    const last = parts[parts.length - 1];
    if (!matchesSimpleSelector(el, last)) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      let found = null;
      while (cur) {
        if (matchesSimpleSelector(cur, parts[i])) {
          found = cur;
          break;
        }
        cur = cur.parentElement;
      }
      if (!found) return false;
      cur = found.parentElement;
    }
    return true;
  }

  let rest = sel;
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(\*=|\^=|=)?(?:"([^"]*)"|'([^']*)'|([^\]]*))?(?:\s+i)?\]/g;
  rest = rest.replace(attrRe, (_, name, op, v1, v2, v3) => {
    const want = (v1 ?? v2 ?? v3 ?? '').toLowerCase();
    const got = String(el.getAttribute(name) ?? '');
    const gotL = got.toLowerCase();
    if (!op) return el.hasAttribute(name) ? '' : '__FAIL__';
    if (op === '=') return gotL === want ? '' : '__FAIL__';
    if (op === '*=') return gotL.includes(want) ? '' : '__FAIL__';
    if (op === '^=') return gotL.startsWith(want) ? '' : '__FAIL__';
    return '__FAIL__';
  });
  if (rest.includes('__FAIL__')) return false;

  const classRe = /\.([a-zA-Z0-9_-]+)/g;
  let cm;
  while ((cm = classRe.exec(rest)) !== null) {
    if (!el.classList.contains(cm[1])) return false;
  }
  const idRe = /#([a-zA-Z0-9_-]+)/g;
  let im;
  while ((im = idRe.exec(rest)) !== null) {
    if (el.id !== im[1]) return false;
  }
  return true;
}

function matchesSelectorList(el, selectorList) {
  return String(selectorList || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((s) => matchesSimpleSelector(el, s));
}

function createTextNode(value) {
  return {
    nodeType: 3,
    nodeValue: String(value),
    textContent: String(value),
    parentElement: null,
    childNodes: [],
    children: [],
  };
}

function createElement(tag, attrs = {}, children = []) {
  const attrMap = new Map();
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null) continue;
    if (k === 'class') attrMap.set('class', String(v));
    else attrMap.set(k.toLowerCase(), String(v));
  }
  const el = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    id: attrMap.get('id') || '',
    className: attrMap.get('class') || '',
    disabled: Boolean(attrs && attrs.disabled),
    isConnected: true,
    parentElement: null,
    childNodes: [],
    children: [],
    _clicked: 0,
    getAttribute(name) {
      const k = String(name).toLowerCase();
      if (k === 'class') return el.className || null;
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    hasAttribute(name) {
      const k = String(name).toLowerCase();
      if (k === 'disabled') return el.disabled || attrMap.has(k);
      return attrMap.has(k);
    },
    setAttribute(name, val) {
      const k = String(name).toLowerCase();
      if (k === 'class') el.className = String(val);
      attrMap.set(k, String(val));
    },
    appendChild(child) {
      child.parentElement = el;
      el.childNodes.push(child);
      if (child.nodeType === 1) el.children.push(child);
      return child;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    closest(sel) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (matchesSelectorList(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const visit = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (matchesSelectorList(c, sel)) out.push(c);
            visit(c);
          }
        }
      };
      visit(el);
      return out;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
    getClientRects() {
      return [{ width: 100, height: 24 }];
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 100, height: 24 };
    },
    click() {
      el._clicked += 1;
      if (typeof el.onClick === 'function') el.onClick();
    },
    get textContent() {
      return el.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    },
    get innerText() {
      return el.textContent;
    },
    get outerHTML() {
      return `<${el.tagName.toLowerCase()}>${el.textContent}</${el.tagName.toLowerCase()}>`;
    },
  };
  el.classList = makeClassList(el);
  for (const child of children) {
    if (typeof child === 'string') el.appendChild(createTextNode(child));
    else if (child) el.appendChild(child);
  }
  return el;
}

function loadContentHarness(hostname = 'gemini.google.com') {
  const docEl = createElement('html');
  const body = createElement('body');
  docEl.appendChild(body);
  const document = {
    documentElement: docEl,
    body,
    title: 'Gemini',
    readyState: 'complete',
    querySelectorAll: (sel) => docEl.querySelectorAll(sel),
    querySelector: (sel) => docEl.querySelector(sel),
    createRange: () => ({ selectNodeContents() {} }),
    execCommand: () => false,
    dispatchEvent: () => {},
  };
  const noop = () => {};
  const ctx = {
    console: { log: noop, warn: noop, error: noop },
    location: { hostname, href: `https://${hostname}/app` },
    document,
    window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    setTimeout: (fn, ms) => {
      // Do not fire background watcher timers automatically during deterministic unit tests
      if (Number(ms) === 200) {
        const id = setTimeout(fn, 0);
        return id;
      }
      return { _fn: fn, unref() {} };
    },
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    clearInterval: noop,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        id: 'test-ext',
        onMessage: { addListener: noop },
        sendMessage: noop,
        lastError: null,
      },
    },
    URL,
    Date,
    Math,
    JSON,
    Array,
    Object,
    Set,
    Map,
    WeakSet,
    RegExp,
    Error,
    Promise,
    Number,
    String,
    Boolean,
    Symbol,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(contentSource, ctx, { filename: 'extension/content.js' });
  return { hooks: ctx.__gbContentDebug, body, document, ctx };
}

function mountPermissionCard(body, promptText, buttons) {
  const container = createElement('div', { class: 'permission-card' });
  container.appendChild(createElement('div', { class: 'prompt-text' }, [promptText]));
  const row = createElement('div', { class: 'actions' });
  const createdBtns = [];
  for (const label of buttons) {
    const b = createElement('button', {}, [label]);
    row.appendChild(b);
    createdBtns.push(b);
  }
  container.appendChild(row);
  body.appendChild(container);
  return { container, buttons: createdBtns };
}

// ---------------------------------------------------------------------------
// 1. Background.js readOnly forwarding & retry/re-injection preservation
// ---------------------------------------------------------------------------
await test('background.js forwards readOnly cleanly on ask & clickPermission and preserves it across re-injection', async () => {
  const sentToTab = [];
  const injectedTabs = [];
  const wsSent = [];
  let mockSocket = null;
  let failNextAskOnce = false;

  class MockWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor() {
      this.readyState = MockWebSocket.CONNECTING;
      mockSocket = this;
      setImmediate(() => {
        this.readyState = MockWebSocket.OPEN;
        if (this.onopen) this.onopen();
      });
    }
    send(data) {
      wsSent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
      if (this.onclose) this.onclose();
    }
  }

  const tabs = [
    { id: 7, url: 'https://gemini.google.com/app', active: false, status: 'complete' },
  ];

  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    WebSocket: MockWebSocket,
    URL,
    Date,
    Math,
    JSON,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Error,
    Promise,
    Number,
    String,
    Boolean,
    Symbol,
    Uint8Array,
    crypto: { getRandomValues: (arr) => { arr.fill(0xab); return arr; } },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => ({ ok: false }),
    AbortSignal,
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        getManifest: () => ({ version: '0.5.1' }),
        onMessage: { addListener() {} },
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
      },
      storage: {
        local: {
          get: async () => ({ sessionId: 'gb-ext-1234567890abcdef' }),
          set: async () => {},
        },
      },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      scripting: {
        executeScript: async ({ target, files }) => {
          injectedTabs.push({ tabId: target.tabId, files });
        },
      },
      tabs: {
        onCreated: { addListener() {} },
        onRemoved: { addListener() {} },
        onReplaced: { addListener() {} },
        onUpdated: { addListener() {} },
        query: async () => tabs,
        get: async (id) => tabs.find((t) => t.id === id) || null,
        create: async ({ url }) => {
          const t = { id: 99, url, active: false, status: 'complete' };
          tabs.push(t);
          return t;
        },
        update: async (id, patch) => {
          const t = tabs.find((x) => x.id === id);
          if (t) Object.assign(t, patch);
          return t;
        },
        remove: async () => {},
        sendMessage: async (tabId, msg) => {
          sentToTab.push({ tabId, msg });
          if (msg.cmd === 'ping') return { ok: true, pong: true, url: 'https://gemini.google.com/app', isGenerating: false };
          if (msg.cmd === 'ask' && failNextAskOnce) {
            failNextAskOnce = false;
            throw new Error('Could not establish connection. Receiving end does not exist.');
          }
          if (msg.cmd === 'ask') {
            return { ok: true, data: { text: 'ok', readOnlySeen: msg.payload.readOnly } };
          }
          if (msg.cmd === 'clickPermission') {
            return { ok: true, data: { clicked: true, readOnlySeen: msg.payload.readOnly } };
          }
          return { ok: true, data: {} };
        },
      },
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(bgSource, ctx, { filename: 'extension/background.js' });

  // Wait for hello, then send welcome with zero pacing so sequential asks run immediately
  for (let i = 0; i < 40 && (!mockSocket || mockSocket.readyState !== 1); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(mockSocket && mockSocket.readyState === 1, 'mock WS should open');
  mockSocket.onmessage({
    data: JSON.stringify({
      type: 'welcome',
      pacing: { minIntervalMs: 0, jitterMs: 0, dailyLimit: 100 },
    }),
  });

  const sendCmd = async (msg) => {
    mockSocket.onmessage({ data: JSON.stringify(msg) });
    for (let i = 0; i < 100; i++) {
      const hit = wsSent.find((m) => m.type === 'result' && m.id === msg.id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('Timed out waiting for WS result ' + msg.id);
  };

  // Case 1: payload.readOnly: true
  const r1 = await sendCmd({
    type: 'cmd',
    id: 'ask-ro-1',
    cmd: 'ask',
    payload: { prompt: 'inspect', provider: 'gemini', readOnly: true },
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.data.readOnlySeen, true);

  // Case 2: top-level msg.readOnly: true
  const r2 = await sendCmd({
    type: 'cmd',
    id: 'ask-ro-2',
    cmd: 'ask',
    readOnly: true,
    payload: { prompt: 'inspect top level', provider: 'gemini' },
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.data.readOnlySeen, true);

  // Case 3: omitted readOnly -> false
  const r3 = await sendCmd({
    type: 'cmd',
    id: 'ask-rw-3',
    cmd: 'ask',
    payload: { prompt: 'normal', provider: 'gemini' },
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.data.readOnlySeen, false);

  // Case 4: re-injection retry preserves readOnly: true
  failNextAskOnce = true;
  injectedTabs.length = 0;
  sentToTab.length = 0;
  const r4 = await sendCmd({
    type: 'cmd',
    id: 'ask-ro-retry-4',
    cmd: 'ask',
    payload: { prompt: 'inspect retry', provider: 'gemini', readOnly: true },
  });
  assert.equal(r4.ok, true);
  assert.equal(r4.data.readOnlySeen, true);
  const askAttempts = sentToTab.filter((x) => x.msg.cmd === 'ask' && x.msg.id === 'ask-ro-retry-4');
  assert.equal(askAttempts.length, 2, 'should retry ask after re-injection');
  assert.equal(askAttempts[0].msg.payload.readOnly, true);
  assert.equal(askAttempts[1].msg.payload.readOnly, true);
  assert.ok(injectedTabs.some((t) => t.files.includes('content.js')), 'should re-inject content.js');

  // Case 5: clickPermission forwards readOnly: true
  const r5 = await sendCmd({
    type: 'cmd',
    id: 'cp-ro-5',
    cmd: 'clickPermission',
    readOnly: true,
    payload: { option: 'allow', confirm: true, provider: 'gemini' },
  });
  assert.equal(r5.ok, true);
  assert.equal(r5.data.readOnlySeen, true);
});

// ---------------------------------------------------------------------------
// 2. Content.js readOnly classifier (strict fail-closed)
// ---------------------------------------------------------------------------
await test('classifyReadOnlyPermissionPrompt blocks mutating, keyword, and ambiguous prompts', () => {
  const { hooks } = loadContentHarness();
  const blockedPrompts = [
    'Allow Gemini to use edit_project_files?',
    'Allow Gemini to use write_file?',
    'Allow Gemini to use edit_file?',
    'Allow Gemini to use delete_file?',
    'Allow Gemini to use run_shell?',
    'Allow Gemini to use run_command?',
    'Allow Gemini to use run_process?',
    'Allow Gemini to use run_script?',
    'Allow Gemini to use write_job_input?',
    'Allow Gemini to use import_host_files?',
    'Allow Gemini to use work_on_project?',
    'Allow Gemini to use read_file and write_file?',
    'Allow Gemini to use read_file and update_settings?',
    'Allow Gemini to run read_file?',
    'Allow Gemini to execute custom inspection?',
    'Allow Gemini to modify config using read_file?',
    'Allow Gemini to access shell terminal?',
    'Allow Gemini to run a command?',
    '要允许 Gemini 写入文件吗？',
    '要允许 Gemini 编辑项目吗？',
    '要允许 Gemini 修改配置吗？',
    '要允许 Gemini 删除文件吗？',
    '要允许 Gemini 执行 read_file 吗？',
    '要允许 Gemini 打开终端运行命令吗？',
    'Allow Gemini to use @webcodex?',
    'Allow Gemini to use unknown_mystery_tool?',
    '',
  ];
  for (const p of blockedPrompts) {
    const res = hooks.classifyReadOnlyPermissionPrompt(p, 'permission');
    assert.equal(res.allowed, false, `Expected BLOCKED for: ${JSON.stringify(p)} (got ${JSON.stringify(res)})`);
  }

  const planRes = hooks.classifyReadOnlyPermissionPrompt('Deep research plan: Start research?', 'deep_research_plan');
  assert.equal(planRes.allowed, false);
});

await test('classifyReadOnlyPermissionPrompt allows strictly read-only inspection prompts', () => {
  const { hooks } = loadContentHarness();
  const safePrompts = [
    'Allow Gemini to use read_files from @webcodex?',
    'Allow Gemini to use list_dir?',
    'Allow Gemini to use search_files?',
    'Allow Gemini to use search_project_texts?',
    'Allow Gemini to use search_file_context?',
    'Allow Gemini to use read_file on src/update_user.js?',
    'Allow Gemini to use inspect_project_artifact?',
    'Allow Gemini to use list_projects?',
    'Allow Gemini to use read_session_discussion_summary?',
    'Allow Gemini to use read_tool_manifest?',
    'Allow Gemini to use get_runtime_status?',
    'Allow Gemini to use list_jobs?',
    'Allow Gemini to use observe_jobs?',
    'Allow Gemini to use read_project_files?',
    '要允许 Gemini 使用 webcodex 的 read_files 吗？',
  ];
  for (const p of safePrompts) {
    const res = hooks.classifyReadOnlyPermissionPrompt(p, 'permission');
    assert.equal(res.allowed, true, `Expected ALLOWED for: ${JSON.stringify(p)} (got ${JSON.stringify(res)})`);
  }
});

// ---------------------------------------------------------------------------
// 3. Content.js autoAllow watcher & clickPermission behavior in readOnly mode
// ---------------------------------------------------------------------------
await test('readOnly watcher blocks mutating/ambiguous prompts, records history visibly, and prefers once over always', async () => {
  const { hooks, body } = loadContentHarness();
  hooks.autoAllowState.readOnlyCount = 1;

  // Mutating tool prompt
  const mut = mountPermissionCard(
    body,
    'Allow Gemini to use edit_project_files from @webcodex?',
    ['Always allow', 'Allow once', 'Deny'],
  );
  assert.equal(hooks.findPendingAutoAllowControl(), null, 'must fail closed on edit_project_files');
  assert.equal(hooks.findNextAutoActionTarget(), null, 'watcher must not schedule edit_project_files');
  assert.ok(mut.buttons.every((b) => b._clicked === 0), 'must never click mutating prompt');
  assert.equal(hooks.autoAllowState.history.length, 1);
  assert.equal(hooks.autoAllowState.history[0].blockedByReadOnly, true);
  assert.equal(hooks.autoAllowState.history[0].skipped, true);
  assert.equal(hooks.autoAllowState.history[0].clicked, false);
  assert.equal(hooks.autoAllowState.history[0].readOnlyDecision.matchedTool, 'edit_project_files');

  // Re-scanning does not duplicate the blocked record
  assert.equal(hooks.findNextAutoActionTarget(), null);
  assert.equal(hooks.autoAllowState.history.length, 1);

  // clickPermission rejects allow/always when readOnly: true, allows deny
  await assert.rejects(
    () => hooks.clickPermission({ option: 'once', confirm: true, readOnly: true }),
    (err) => err && err.code === 'READ_ONLY_BLOCKED',
  );
  await assert.rejects(
    () => hooks.clickPermission({ option: 'always', confirm: true, readOnly: true }),
    (err) => err && err.code === 'READ_ONLY_BLOCKED',
  );
  const denyRes = await hooks.clickPermission({ option: 'deny', confirm: true, readOnly: true });
  assert.equal(denyRes.clicked, true);
  assert.equal(mut.buttons[2]._clicked, 1);

  // Regression: after a mutating prompt with [Always allow, Allow once, Deny] is blocked in readOnly mode,
  // dropping readOnlyCount back to 0 must NOT cause the watcher to auto-click the sibling 'always' button.
  assert.equal(hooks.autoAllowState.tried.has(mut.buttons[0]), true, 'sibling always button must be marked tried');
  assert.equal(hooks.autoAllowState.tried.has(mut.buttons[1]), true, 'once button must be marked tried');
  hooks.autoAllowState.readOnlyCount = 0;
  assert.equal(hooks.findNextAutoActionTarget(), null, 'watcher must NOT click sibling always button after readOnly ends');
  hooks.autoAllowState.readOnlyCount = 1;

  // Replace DOM with safe read-only prompt having [Always allow, Allow once, Deny]
  body.childNodes.length = 0;
  body.children.length = 0;
  const safe = mountPermissionCard(
    body,
    'Allow Gemini to use read_files from @webcodex?',
    ['Always allow', 'Allow once', 'Deny'],
  );
  const target = hooks.findPendingAutoAllowControl();
  assert.ok(target, 'safe read_files prompt should be auto-allowable');
  assert.equal(target.option, 'once', 'readOnly mode must prefer once over always');
  assert.equal(target.btn, safe.buttons[1]);

  // Replace DOM with safe prompt having ONLY [Always allow, Deny]
  body.childNodes.length = 0;
  body.children.length = 0;
  mountPermissionCard(
    body,
    'Allow Gemini to use read_files from @webcodex?',
    ['Always allow', 'Deny'],
  );
  assert.equal(hooks.findPendingAutoAllowControl(), null, 'readOnly mode must refuse always-only prompt');
  const blockedAlwaysOnly = hooks.findPendingReadOnlyBlockedPrompt();
  assert.ok(blockedAlwaysOnly);
  assert.equal(blockedAlwaysOnly.readOnlyDecision.code, 'only_always_allow_available');

  // When readOnlyCount drops to 0, normal behavior prefers 'always' (for an unblocked card)
  hooks.autoAllowState.readOnlyCount = 0;
  const normalTarget = hooks.findPendingAutoAllowControl();
  assert.ok(normalTarget);
  assert.equal(normalTarget.option, 'always');
});

await test('runScheduledAutoAllow readOnly recheck marks all sibling non-deny buttons tried', async () => {
  const { hooks, body } = loadContentHarness();
  const card = mountPermissionCard(
    body,
    'Allow Gemini to use run_command from @webcodex?',
    ['Always allow', 'Allow once', 'Deny'],
  );
  // Simulate a timer scheduled just before readOnly mode became active
  hooks.autoAllowState.readOnlyCount = 1;
  await hooks.runScheduledAutoAllow(card.buttons[1], 'permission', 100);
  assert.ok(card.buttons.every((b) => b._clicked === 0), 'must never click blocked card');
  assert.equal(hooks.autoAllowState.tried.has(card.buttons[0]), true, 'sibling always button marked tried');
  assert.equal(hooks.autoAllowState.tried.has(card.buttons[1]), true, 'once button marked tried');
  hooks.autoAllowState.readOnlyCount = 0;
  assert.equal(hooks.findNextAutoActionTarget(), null, 'must not auto-click sibling always after readOnly ends');
});

// ---------------------------------------------------------------------------
// 4. Gemini DOM code-block extraction -> fenced ```json Markdown (not JSON{)
// ---------------------------------------------------------------------------
await test('Gemini <code-block> with JSON header emits fenced ```json block instead of JSON{', () => {
  const { hooks } = loadContentHarness();
  const sampleJson = '{\n  "name": "gemini-bridge",\n  "version": "0.5.1"\n}';
  const md = createElement('div', { class: 'markdown' }, [
    createElement('p', {}, ['Here is the manifest:']),
    createElement('code-block', {}, [
      createElement('div', { class: 'code-block' }, [
        createElement('div', { class: 'code-block-decoration header-formatted gds-title-s' }, [
          createElement('span', {}, ['JSON']),
          createElement('button', { 'aria-label': 'Copy code' }, ['Copy']),
        ]),
        createElement('div', { class: 'formatted-code-block-internal-container' }, [
          createElement('div', { class: 'animated-opacity' }, [
            createElement('pre', {}, [
              createElement('code', { role: 'text', 'data-test-id': 'code-content', class: 'code-container formatted' }, [
                sampleJson,
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const bundle = hooks.convertDomToBundle(md);
  assert.ok(!bundle.text.includes('JSON{'), `must not glue JSON to {, got:\n${bundle.text}`);
  assert.ok(bundle.text.includes('```json\n{\n  "name": "gemini-bridge",\n  "version": "0.5.1"\n}\n```'), `unexpected markdown:\n${bundle.text}`);
  assert.equal(bundle.artifacts.length, 1);
  assert.equal(bundle.artifacts[0].lang, 'json');
});

await test('Gemini .code-block without <code-block> or <pre> emits fenced ```json with indentation', () => {
  const { hooks } = loadContentHarness();
  const card = createElement('div', { class: 'markdown' }, [
    createElement('div', { class: 'code-block' }, [
      createElement('div', { class: 'header-formatted' }, [
        createElement('span', {}, ['JSON']),
      ]),
      createElement('div', { class: 'formatted-code-block-internal-container' }, [
        createElement('div', {}, ['{']),
        createElement('div', {}, ['  "name": "gemini-bridge"']),
        createElement('div', {}, ['}']),
      ]),
    ]),
  ]);

  const bundle = hooks.convertDomToBundle(card);
  assert.ok(!bundle.text.includes('JSON{'), `must not glue JSON to {, got:\n${bundle.text}`);
  assert.equal(bundle.text, '```json\n{\n  "name": "gemini-bridge"\n}\n```');
});

await test('Gemini <code-block> with unlabeled header div + .code-container emits fenced ```json', () => {
  const { hooks } = loadContentHarness();
  const block = createElement('code-block', {}, [
    createElement('div', {}, [
      createElement('span', {}, ['JSON']),
      createElement('button', { 'aria-label': 'Copy code' }, ['Copy']),
    ]),
    createElement('div', { class: 'code-container' }, ['{\n  "ok": true\n}']),
  ]);

  const bundle = hooks.convertDomToBundle(block);
  assert.ok(!bundle.text.includes('JSON{'));
  assert.equal(bundle.text, '```json\n{\n  "ok": true\n}\n```');
});

await test('Other provider <pre><code class="language-python"> preserves indentation and heading with header-formatted is kept', () => {
  const { hooks } = loadContentHarness('chatgpt.com');
  const root = createElement('div', { class: 'markdown' }, [
    createElement('h2', { class: 'header-formatted' }, ['Example']),
    createElement('p', {}, ['Call ', createElement('code', {}, ['foo()']), ':']),
    createElement('pre', {}, [
      createElement('code', { class: 'language-python' }, ['def foo():\n    return 42']),
    ]),
  ]);

  const bundle = hooks.convertDomToBundle(root);
  assert.ok(bundle.text.includes('## Example'), `heading should not be stripped:\n${bundle.text}`);
  assert.ok(bundle.text.includes('Call `foo()`:'), `inline code preserved:\n${bundle.text}`);
  assert.ok(bundle.text.includes('```python\ndef foo():\n    return 42\n```'), `python fence preserved:\n${bundle.text}`);
});

console.log(`\nALL ${passed} TESTS PASSED`);
