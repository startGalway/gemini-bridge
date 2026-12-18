'use strict';

// Gemini Bridge - content script (runs inside the real Gemini tab's isolated world).
// Responsibilities:
//   - locate the Quill/contenteditable prompt box
//   - write the prompt with a real editing command (execCommand insertText)
//   - click the real send button (or dispatch Enter as fallback)
//   - wait until generation finishes (stop button gone + text stable)
//   - extract the model's answer text and return it to the background worker

(() => {
  if (globalThis.__geminiBridgeInjected) return;
  globalThis.__geminiBridgeInjected = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const now = () => Date.now();

  function currentProvider() {
    const h = (location && location.hostname ? location.hostname : '').toLowerCase();
    if (h === 'chatgpt.com' || h === 'chat.openai.com') return 'chatgpt';
    return 'gemini';
  }

  class BridgeError extends Error {
    constructor(code, message, data) {
      super(message);
      this.name = 'BridgeError';
      this.code = code;
      this.data = data;
    }
  }

  // ---------------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------------
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    return el.getClientRects().length > 0;
  }

  function describe(el) {
    if (!el) return null;
    const cls = typeof el.className === 'string' ? el.className : '';
    const out = {
      tag: el.tagName ? el.tagName.toLowerCase() : '',
      id: el.id || undefined,
      cls: cls.trim().split(/\s+/).filter(Boolean).slice(0, 8).join(' ') || undefined,
    };
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) out.ariaLabel = aria;
    const role = el.getAttribute && el.getAttribute('role');
    if (role) out.role = role;
    const testId = el.getAttribute && el.getAttribute('data-test-id');
    if (testId) out.testId = testId;
    return out;
  }

  function normText(s) {
    return String(s || '').replace(/\u00a0/g, ' ').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();
  }

  // ---------------------------------------------------------------------------
  // Selectors (heuristic, resilient to Gemini front-end redesigns)
  // ---------------------------------------------------------------------------
  const GEMINI_EDITOR_SELECTORS = [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    '[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]',
    '[contenteditable="true"]',
  ];

  const CHATGPT_EDITOR_SELECTORS = [
    '#prompt-textarea[contenteditable="true"]',
    'div.ProseMirror#prompt-textarea',
    'div.ProseMirror[contenteditable="true"]',
    'textarea#prompt-textarea',
    '[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]',
  ];

  function editorScore(el) {
    let score = 0;
    const label = [
      el.getAttribute('aria-label') || '',
      el.getAttribute('data-placeholder') || '',
      el.getAttribute('placeholder') || '',
    ].join(' ');
    if (/prompt|message|ask|type|input|输入|提问|询问|消息/i.test(label)) score += 2;
    if (el.id === 'prompt-textarea') score += 4;
    if (el.classList && el.classList.contains('ProseMirror')) score += 2;
    if (el.closest('rich-textarea')) score += 2;
    if (el.closest('input-area-v2, input-area, .input-area, .input-area-container, form')) score += 2;
    if (el.closest('main')) score += 1;
    if (el.classList && el.classList.contains('ql-editor')) score += 1;
    return score;
  }

  function findEditor() {
    const selectors = currentProvider() === 'chatgpt' ? CHATGPT_EDITOR_SELECTORS : GEMINI_EDITOR_SELECTORS;
    for (const sel of selectors) {
      let els = [];
      try { els = Array.from(document.querySelectorAll(sel)); } catch (_) { els = []; }
      els = els.filter(isVisible).filter((el) => !el.closest('model-response, user-query, message-content, [data-message-author-role]'));
      if (els.length) {
        els.sort((a, b) => editorScore(b) - editorScore(a));
        return els[0];
      }
    }
    return null;
  }

  function allButtons() {
    return Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
  }

  function labelOf(btn) {
    return [
      btn.getAttribute('aria-label') || '',
      btn.getAttribute('title') || '',
      btn.getAttribute('data-test-id') || '',
      btn.getAttribute('data-testid') || '',
      btn.getAttribute('mattooltip') || '',
      btn.getAttribute('aria-description') || '',
    ].join(' ').trim();
  }

  function iconName(btn) {
    const icon = btn.querySelector('mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded, .material-icons, span.mat-icon, i');
    if (!icon) return '';
    return String(icon.getAttribute('fonticon') || icon.getAttribute('data-mat-icon-name') || icon.textContent || '').trim().toLowerCase();
  }

  function isDisabled(btn) {
    return !!(btn.disabled || btn.getAttribute('aria-disabled') === 'true' || /\bdisabled\b/.test(String(btn.className || '')));
  }

  // Sidebar "更多选项" menu triggers carry conversation titles in their aria-label
  // (e.g. "“Stop service”的更多选项") and must never be mistaken for a stop/send control.
  function isMenuLike(btn) {
    if (!btn || btn.nodeType !== 1) return false;
    if (btn.getAttribute('role') === 'menuitem') return true;
    if (btn.hasAttribute('mat-mdc-menu-trigger') || /\bmat-mdc-menu-trigger\b/.test(String(btn.className || ''))) return true;
    const popup = btn.getAttribute('aria-haspopup');
    if (popup === 'menu' || popup === 'listbox' || popup === 'dialog' || popup === 'true') return true;
    if (btn.closest('nav, side-nav, side-nav-v2, .side-nav, [role="navigation"], [role="menu"], mat-menu, .mat-mdc-menu-panel')) return true;
    return false;
  }

  function isStopButton(btn) {
    if (isMenuLike(btn)) return false;
    if (btn.getAttribute('data-testid') === 'stop-button') return true;
    const label = labelOf(btn);
    if (/stop|停止|中断|终止|取消回答/i.test(label)) return true;
    const icon = iconName(btn);
    return icon === 'stop' || icon === 'stop_circle';
  }

  function findStopButtons() {
    return allButtons().filter(isStopButton);
  }

  function findSendCandidates() {
    const out = [];
    for (const btn of allButtons()) {
      if (btn.closest('model-response, user-query, [data-message-author-role]')) continue;
      if (isStopButton(btn) || isMenuLike(btn)) continue;
      let score = 0;
      const label = labelOf(btn);
      if (/(^|[^a-z])send([^a-z]|$)|发送|提交/i.test(label)) score += 3;
      const icon = iconName(btn);
      if (icon === 'send') score += 3;
      if (/\bsend-button\b/.test(String(btn.className || ''))) score += 2;
      if (btn.getAttribute('data-test-id') === 'send-button' || btn.getAttribute('data-testid') === 'send-button') score += 4;
      if (score > 0) out.push({ btn, score });
    }
    out.sort((a, b) => b.score - a.score);
    return out.map((x) => x.btn);
  }

  function findNewChatButtons() {
    const out = [];
    const direct = document.querySelectorAll('[data-test-id="new-chat-button"], [data-testid="create-new-chat-button"], button[aria-label="New chat"], a[aria-label="New chat"]');
    for (const el of direct) if (isVisible(el)) out.push(el);
    for (const el of document.querySelectorAll('button, [role="button"], a[href]')) {
      if (out.includes(el)) continue;
      if (!isVisible(el)) continue;
      const label = [el.getAttribute('aria-label') || '', el.getAttribute('title') || '', el.getAttribute('data-test-id') || '', el.getAttribute('data-testid') || '', el.getAttribute('mattooltip') || ''].join(' ').trim();
      if (/^(new chat|new conversation|start new chat|新聊天|新建聊天|新对话|发起新对话|新建对话|开始新对话)$/i.test(label)) out.push(el);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Permission prompts (e.g. "Webcodex 要允许 Gemini 使用“edit project files”吗？"
  // with 不允许 / 允许一次 / 始终允许, or the two-button English card
  // "Let Gemini use "search webcodex resources" from Webcodex" with 拒绝 / 允许).
  // Detection is read-only. Clicking only happens on an explicit clickPermission
  // command that carries confirm:true (or from the auto-allow watcher).
  // ---------------------------------------------------------------------------
  const PERMISSION_LABELS = {
    // Persistent / full grant
    always: ['始终允许', '总是允许', '一律允许', 'always allow', 'allow always', 'always'],
    // Generic two-button prompt: 拒绝 / 允许 ("Let Gemini use … from Webcodex")
    allow: ['允许', '允许此操作', '同意', 'allow', 'approve', 'accept'],
    // Explicit one-time grant — detected, but never auto-clicked
    once: ['允许一次', '仅此一次', 'allow once', 'allow this time'],
    deny: ['不允许', '拒绝', '禁止', 'decline', "don't allow", 'don’t allow', 'block', 'deny'],
  };

  function accessibleTextOf(btn) {
    const aria = normText(btn.getAttribute('aria-label') || '');
    const text = normText(btn.innerText || btn.textContent || '');
    return { aria, text };
  }

  function permissionOptionOf(btn) {
    const { aria, text } = accessibleTextOf(btn);
    const texts = [text.toLowerCase(), aria.toLowerCase()];
    for (const option of Object.keys(PERMISSION_LABELS)) {
      for (const label of PERMISSION_LABELS[option]) {
        const l = label.toLowerCase();
        if (texts.some((t) => t === l)) return option;
      }
    }
    return null;
  }

  function optionKindsWithin(root) {
    const kinds = new Set();
    for (const b of Array.from(root.querySelectorAll('button, [role="button"]'))) {
      if (!isVisible(b)) continue;
      const o = permissionOptionOf(b);
      if (o) kinds.add(o);
    }
    return kinds;
  }

  // Returns the prompt text if btn belongs to a multi-option permission prompt, else ''.
  function permissionContextText(btn) {
    let bar = null;
    let best = null;
    let ctx = btn.parentElement;
    for (let depth = 0; depth < 16 && ctx && ctx !== document.documentElement; depth++, ctx = ctx.parentElement) {
      if (optionKindsWithin(ctx).size < 2) continue;
      if (!bar) bar = ctx;
      const txt = normText(ctx.innerText || '');
      if (txt.length >= 16 && txt.length <= 3000 && /(要允许|允许\s*Gemini|权限|permission|allow\s+gemini|let\s+gemini|gemini\s+use|tool:|edit project|webcodex|是否允许|请求访问)/i.test(txt)) { best = ctx; break; }
    }
    const target = best || bar;
    if (!target) return '';
    return normText(target.innerText || '').slice(0, 900);
  }

  function collectPermissionControls() {
    const out = [];
    for (const btn of allButtons()) {
      const option = permissionOptionOf(btn);
      if (!option) continue;
      const contextText = permissionContextText(btn);
      if (!contextText) continue;
      const { aria, text } = accessibleTextOf(btn);
      out.push({ btn, option, label: text || aria, contextText });
    }
    return out;
  }

  function inspectPermissionPrompt() {
    const controls = collectPermissionControls();
    const buttons = controls.map((c) => ({
      option: c.option,
      label: c.label,
      disabled: isDisabled(c.btn),
      tag: c.btn.tagName.toLowerCase(),
      ariaLabel: c.btn.getAttribute('aria-label') || undefined,
      cls: (typeof c.btn.className === 'string' ? c.btn.className : '').trim().split(/\s+/).slice(0, 6).join(' ') || undefined,
      html: (c.btn.outerHTML || '').slice(0, 500),
    }));
    const contexts = Array.from(new Set(controls.map((c) => c.contextText)));
    // An answered permission card stays visible in the chat history with its buttons disabled.
    // `pending` / `actionableOptions` only reflect buttons that can still be clicked.
    const pendingControls = controls.filter((c) => !isDisabled(c.btn));
    const actionableOptions = Array.from(new Set(pendingControls.map((c) => c.option)));
    return {
      found: controls.length > 0,
      pending: pendingControls.length > 0,
      actionableOptions,
      options: Array.from(new Set(controls.map((c) => c.option))),
      buttons,
      contexts,
      url: location.href,
      title: document.title,
    };
  }

  async function clickPermission(payload) {
    const option = String((payload && payload.option) || '').toLowerCase();
    if (!PERMISSION_LABELS[option]) throw new BridgeError('BAD_OPTION', 'option 必须是 always / allow / once / deny');
    if (!payload || payload.confirm !== true) throw new BridgeError('CONFIRM_REQUIRED', '未确认：需要 confirm:true 才会点击权限按钮');
    const controls = collectPermissionControls();
    const matches = controls.filter((c) => c.option === option && !isDisabled(c.btn));
    const prompt = inspectPermissionPrompt();
    if (!matches.length) throw new BridgeError('PERMISSION_BUTTON_NOT_FOUND', '未找到可见且可用的权限按钮：' + option, { permissionPrompt: prompt });
    if (matches.length > 1) throw new BridgeError('PERMISSION_AMBIGUOUS', '找到 ' + matches.length + ' 个匹配的权限按钮，已放弃点击', { permissionPrompt: prompt });
    const target = matches[0];
    const samePrompt = controls.filter((c) => c.contextText === target.contextText);
    const kinds = new Set(samePrompt.map((c) => c.option));
    if (kinds.size < 2) throw new BridgeError('NOT_A_PERMISSION_PROMPT', '同一上下文中没有出现多个权限选项，已放弃点击', { permissionPrompt: prompt });
    const before = { option, label: target.label, contextText: target.contextText, url: location.href, title: document.title, clickedAt: new Date().toISOString() };
    try { target.btn.click(); } catch (e) { throw new BridgeError('CLICK_FAILED', '点击权限按钮失败: ' + String((e && e.message) || e)); }
    let dismissed = false;
    const started = now();
    while (now() - started < 5000) {
      await sleep(200);
      // Dismissed = the clicked button is gone, disabled, or no longer belongs to the same prompt.
      const stillActionable = collectPermissionControls().some((c) => c.btn === target.btn && c.contextText === target.contextText && !isDisabled(c.btn));
      if (!stillActionable) { dismissed = true; break; }
    }
    return { clicked: true, ...before, dismissed };
  }

  // Returns the single actionable auto-approve control inside a pending permission prompt, or null.
  // Priority inside one prompt: "始终允许" (always) > generic "允许" / "Allow" (allow).
  // Explicit one-time buttons ("允许一次" / "Allow once") are never auto-clicked.
  function findPendingAutoAllowControl() {
    const controls = collectPermissionControls();
    const groups = new Map();
    for (const c of controls) {
      if (!groups.has(c.contextText)) groups.set(c.contextText, []);
      groups.get(c.contextText).push(c);
    }
    const targets = [];
    for (const list of groups.values()) {
      const kinds = new Set(list.map((c) => c.option));
      if (kinds.size < 2) continue;
      const pending = list.filter((c) => !isDisabled(c.btn));
      let target = pending.filter((c) => c.option === 'always');
      if (!target.length) target = pending.filter((c) => c.option === 'allow');
      if (target.length > 1) return null; // ambiguous inside this prompt -> click nothing
      if (target.length === 1) targets.push(target[0]);
    }
    if (targets.length !== 1) return null;
    return targets[0];
  }

  // ---------------------------------------------------------------------------
  // Persistent auto-allow watcher. Runs as soon as content.js is loaded in ANY
  // Gemini tab, independent of ask/probe/relay commands. Primary trigger is a
  // MutationObserver; an initial scan plus a slow safety-net interval cover cards
  // that already existed when the script was injected (on-demand injection) or
  // attribute-only enabling/disabling of buttons.
  //   detect pending auto-allow ("始终允许" or generic "允许"/"Allow")
  //     ->  wait random 1000–2000 ms  ->  re-validate  ->  click once.
  // Every new prompt button gets its own random delay; a button already attempted is
  // never retried. `ask --no-auto-allow` pauses the watcher only for that ask.
  // ---------------------------------------------------------------------------
  const autoAllowState = {
    started: false,
    tried: new WeakSet(),
    timer: null,
    scheduledBtn: null,
    scheduledAt: 0,
    delayMs: 0,
    clicking: false,
    lastClickedAt: 0,
    suppressCount: 0,
    seq: 0,
    history: [],
    lastScanAt: 0,
    scanTimer: null,
  };

  function autoAllowEventsSince(t) {
    return autoAllowState.history.filter((e) => e.atMs >= t);
  }

  function recordAutoAllow(entry) {
    const e = { seq: ++autoAllowState.seq, atMs: now(), at: new Date().toISOString(), ...entry };
    autoAllowState.history.push(e);
    if (autoAllowState.history.length > 100) autoAllowState.history.splice(0, autoAllowState.history.length - 100);
    return e;
  }

  function requestAutoAllowScan() {
    if (!autoAllowState.started || autoAllowState.scanTimer) return;
    if (autoAllowState.suppressCount > 0) return;
    const wait = Math.max(250, 600 - (now() - autoAllowState.lastScanAt));
    autoAllowState.scanTimer = setTimeout(() => {
      autoAllowState.scanTimer = null;
      autoAllowWatchScan();
    }, wait);
  }

  async function runScheduledAutoAllow(btn, delayMs) {
    if (autoAllowState.suppressCount > 0) return; // paused for this ask; will be picked up again later
    if (!btn.isConnected || isDisabled(btn)) {
      recordAutoAllow({ delayMs, source: 'watcher', skipped: true, reason: '按钮在等待期间已消失或禁用，未点击' });
      return;
    }
    const cur = findPendingAutoAllowControl();
    if (!cur || cur.btn !== btn) {
      recordAutoAllow({ delayMs, source: 'watcher', skipped: true, reason: '等待期间权限卡已变化，未点击' });
      return;
    }
    autoAllowState.clicking = true;
    try {
      const res = await clickPermission({ option: cur.option, confirm: true });
      autoAllowState.lastClickedAt = now();
      recordAutoAllow({ delayMs, source: 'watcher', ...res });
      try { console.log('[GeminiBridge] auto-allowed permission prompt', JSON.stringify({ delayMs, label: res.label, dismissed: res.dismissed })); } catch (_) { /* ignore */ }
    } catch (e) {
      recordAutoAllow({ delayMs, source: 'watcher', error: String((e && e.message) || e), code: e && e.code });
    } finally {
      autoAllowState.clicking = false;
      autoAllowState.scheduledBtn = null;
      requestAutoAllowScan();
    }
  }

  function autoAllowWatchScan() {
    autoAllowState.lastScanAt = now();
    if (!autoAllowState.started || autoAllowState.suppressCount > 0) return;
    if (autoAllowState.timer || autoAllowState.clicking) return;
    const pending = findPendingAutoAllowControl();
    if (!pending || autoAllowState.tried.has(pending.btn)) return;
    const btn = pending.btn;
    const delayMs = randInt(1000, 2000);
    autoAllowState.scheduledBtn = btn;
    autoAllowState.scheduledAt = now();
    autoAllowState.delayMs = delayMs;
    autoAllowState.timer = setTimeout(() => {
      autoAllowState.timer = null;
      if (autoAllowState.suppressCount > 0) { autoAllowState.scheduledBtn = null; return; }
      autoAllowState.tried.add(btn);
      runScheduledAutoAllow(btn, delayMs);
    }, delayMs);
  }

  function startAutoAllowWatcher() {
    if (autoAllowState.started) return;
    autoAllowState.started = true;
    try {
      // Permission cards are inserted into the chat DOM; childList/subtree is the primary signal.
      const mo = new MutationObserver(() => requestAutoAllowScan());
      mo.observe(document.documentElement || document, { childList: true, subtree: true });
    } catch (_) { /* ignore */ }
    // Card already present when the script is injected on demand.
    setTimeout(() => autoAllowWatchScan(), 350);
    // Slow safety net for attribute-only changes (buttons becoming enabled/disabled).
    setInterval(() => { if (autoAllowState.suppressCount === 0) autoAllowWatchScan(); }, 2500);
    requestAutoAllowScan();
  }

  const GEMINI_RESPONSE_SELECTORS = [
    'model-response',
    'message-content.model-response-text',
    'message-content',
    '.response-container-content',
  ];

  const CHATGPT_RESPONSE_SELECTORS = [
    '[data-message-author-role="assistant"]',
    'article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"]',
    '.agent-turn',
  ];

  function getResponseElements() {
    const selectors = currentProvider() === 'chatgpt' ? CHATGPT_RESPONSE_SELECTORS : GEMINI_RESPONSE_SELECTORS;
    for (const sel of selectors) {
      let els = [];
      try { els = Array.from(document.querySelectorAll(sel)); } catch (_) { els = []; }
      if (sel === 'model-response') {
        els = els.filter((el) => !el.parentElement || !el.parentElement.closest('model-response'));
      }
      els = els.filter((el) => !el.closest('.side-panel, [role="dialog"], nav, header'));
      const visible = els.filter(isVisible);
      if (visible.length) return visible;
    }
    return [];
  }

  // Gemini streams answers inside elements whose *rendered* text (innerText) can lag
  // behind the DOM (reveal animations / content-visibility), while textContent already
  // holds the complete answer. So extract from the DOM tree directly, adding newlines
  // at block boundaries, and never rely on innerText for model answers.
  const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'TABLE', 'TR', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'HR', 'DL', 'DT', 'DD', 'FIGURE', 'FIGCAPTION']);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'BUTTON', 'MAT-ICON', 'SVG', 'AUDIO', 'VIDEO', 'CANVAS']);

  function normalizeBlock(s) {
    const lines = String(s || '').replace(/\r/g, '').replace(/\u00a0/g, ' ').replace(/\u200b/g, '')
      .split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean);
    // A list marker emitted by the DOM walker may sit on its own line when the <li>
    // starts with a block element (e.g. "<li><p>200 OK…</p></li>"). Merge it back.
    const merged = [];
    for (let i = 0; i < lines.length; i++) {
      if (/^(\d+\.|[-*])$/.test(lines[i]) && i + 1 < lines.length) {
        merged.push(lines[i] + ' ' + lines[i + 1]);
        i++;
      } else {
        merged.push(lines[i]);
      }
    }
    return merged.join('\n').trim();
  }

  function domText(root) {
    const out = [];
    const walk = (node) => {
      if (node.nodeType === 3) { out.push(node.nodeValue || ''); return; }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) return;
      if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return;
      if (node.classList && (node.classList.contains('cdk-visually-hidden') || node.classList.contains('mat-mdc-button-touch-target'))) return;
      if (tag === 'BR') { out.push('\n'); return; }
      const block = BLOCK_TAGS.has(tag);
      if (block) out.push('\n');
      if (tag === 'LI' && node.parentElement) {
        const pt = node.parentElement.tagName;
        if (pt === 'OL') {
          const idx = Array.from(node.parentElement.children).filter((c) => c.tagName === 'LI').indexOf(node) + 1;
          if (idx > 0) out.push(idx + '. ');
        } else if (pt === 'UL') {
          out.push('- ');
        }
      }
      for (const c of Array.from(node.childNodes)) walk(c);
      if (block) out.push('\n');
    };
    walk(root);
    return normalizeBlock(out.join(''));
  }

  function extractResponseText(el) {
    try {
      const md = Array.from(el.querySelectorAll('.markdown')).filter((m) => !m.closest('model-thoughts, model-thoughts *, .thoughts, .thought-container, .thinking'));
      const tops = md.filter((m) => !md.some((o) => o !== m && o.contains(m)));
      for (let i = tops.length - 1; i >= 0; i--) {
        let t = domText(tops[i]);
        if (!t) t = normalizeBlock(tops[i].textContent || '');
        if (t) return t;
      }
    } catch (_) { /* fall through */ }
    return domText(el) || normalizeBlock(el.textContent || '');
  }

  function isEditorEmpty(el) {
    if (!el) return true;
    return normText(el.innerText || el.textContent || '') === '';
  }

  // Buttons in the prompt-box area (used by diagnostics only).
  function inputAreaButtons(max) {
    const editor = findEditor();
    let scope = null;
    if (editor) scope = editor.closest('input-area-v2, input-area, .input-area, .input-area-container, form') || editor.closest('rich-textarea');
    if (!scope) return [];
    return Array.from(scope.querySelectorAll('button, [role="button"], [role="radio"], [role="tab"]')).map((b) => ({
      ...describe(b),
      title: b.getAttribute('title') || undefined,
      icon: iconName(b) || undefined,
      text: (b.innerText || '').trim().slice(0, 24) || undefined,
      disabled: isDisabled(b),
      html: (b.outerHTML || '').slice(0, 420),
    })).slice(0, max || 8);
  }

  function stopLikeElements() {
    const sel = '[class*="stop" i], [aria-label*="stop" i], [aria-label*="停止"], [data-test-id*="stop" i], [id*="stop" i]';
    let els = [];
    try { els = Array.from(document.querySelectorAll(sel)).filter(isVisible); } catch (_) { els = []; }
    return els.slice(0, 8).map((el) => ({ ...describe(el), text: (el.innerText || '').trim().slice(0, 24) || undefined, html: (el.outerHTML || '').slice(0, 320) }));
  }

  function summarizeTree(el, depth, maxChildren) {
    const out = [];
    for (const c of Array.from(el.children).slice(0, maxChildren || 6)) {
      const cls = typeof c.className === 'string' ? c.className : '';
      out.push({
        tag: c.tagName.toLowerCase(),
        cls: cls.trim().split(/\s+/).slice(0, 5).join(' ') || undefined,
        innerTextLen: (c.innerText || '').length,
        textContentLen: (c.textContent || '').length,
        children: depth > 0 ? summarizeTree(c, depth - 1, 6) : undefined,
      });
    }
    return out;
  }

  function responseDetail(el) {
    if (!el) return null;
    const rawInner = el.innerText || '';
    const mdAll = Array.from(el.querySelectorAll('.markdown'));
    return {
      tag: el.tagName.toLowerCase(),
      innerTextLen: rawInner.length,
      textContentLen: (el.textContent || '').length,
      innerTextHead: rawInner.slice(0, 160),
      innerTextTail: rawInner.slice(-160),
      markdownCount: mdAll.length,
      markdownBlocks: mdAll.slice(0, 24).map((m) => {
        const t = m.innerText || '';
        const cls = typeof m.className === 'string' ? m.className : '';
        return {
          cls: cls.trim().split(/\s+/).slice(0, 5).join(' '),
          innerTextLen: t.length,
          textContentLen: (m.textContent || '').length,
          visible: isVisible(m),
          head: t.slice(0, 48),
          tail: t.slice(-40),
          parentTag: m.parentElement ? m.parentElement.tagName.toLowerCase() : '',
          parentCls: m.parentElement && typeof m.parentElement.className === 'string' ? m.parentElement.className.trim().split(/\s+/).slice(0, 4).join(' ') : '',
        };
      }),
      structure: summarizeTree(el, 3, 8),
    };
  }

  // ---------------------------------------------------------------------------
  // Diagnostics
  // ---------------------------------------------------------------------------
  function probe() {
    const editor = findEditor();
    const sends = findSendCandidates().slice(0, 5).map((b) => ({ ...describe(b), disabled: isDisabled(b) }));
    const stops = findStopButtons().slice(0, 3).map(describe);
    const newChats = findNewChatButtons().slice(0, 3).map(describe);
    const responses = getResponseElements();
    const all = allButtons();
    const visibleButtons = all.slice(0, 400).map((b) => ({
      ...describe(b),
      title: b.getAttribute('title') || undefined,
      text: (b.innerText || '').trim().slice(0, 40) || undefined,
      disabled: isDisabled(b),
      html: (b.outerHTML || '').slice(0, 260),
    }));
    let containerButtons = [];
    let editorAreaHtml = '';
    if (editor) {
      const area = editor.closest('input-area-v2, input-area, .input-area, .input-area-container, form')
        || editor.closest('rich-textarea');
      const scope = area || editor.parentElement;
      if (scope) {
        containerButtons = Array.from(scope.querySelectorAll('button, [role="button"]')).map((b) => ({
          ...describe(b),
          title: b.getAttribute('title') || undefined,
          text: (b.innerText || '').trim().slice(0, 40) || undefined,
          disabled: isDisabled(b),
          html: (b.outerHTML || '').slice(0, 500),
        }));
        if (area) {
          const wrapper = area.parentElement && area.parentElement.childElementCount <= 3 ? area.parentElement : area;
          editorAreaHtml = (wrapper.outerHTML || '').slice(0, 8000);
        }
      }
    }
    const errors = Array.from(document.querySelectorAll('[role="alert"], .error, .error-message'))
      .filter(isVisible).slice(0, 5).map((e) => (e.innerText || '').trim().slice(0, 200));
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      editor: editor ? { ...describe(editor), textPreview: (editor.innerText || '').slice(0, 80) } : null,
      sendButtons: sends,
      stopButtons: stops,
      newChatButtons: newChats,
      responseCount: responses.length,
      lastResponsePreview: responses.length ? extractResponseText(responses[responses.length - 1]).slice(0, 240) : '',
      lastResponseDetail: responses.length ? responseDetail(responses[responses.length - 1]) : null,
      allButtonCount: all.length,
      visibleButtons,
      editorAreaButtons: containerButtons,
      editorAreaHtml,
      permissionPrompt: inspectPermissionPrompt(),
      autoAllowWatcher: {
        started: autoAllowState.started,
        scheduled: !!autoAllowState.scheduledBtn,
        scheduledAt: autoAllowState.scheduledAt || undefined,
        delayMs: autoAllowState.delayMs || undefined,
        clicking: autoAllowState.clicking,
        suppressCount: autoAllowState.suppressCount,
        lastClickedAt: autoAllowState.lastClickedAt || undefined,
        recent: autoAllowState.history.slice(-10),
      },
      errors,
      provider: currentProvider(),
      activeModel: getActiveModelName(),
      fileInputCount: document.querySelectorAll('input[type="file"]').length,
    };
  }

  // ---------------------------------------------------------------------------
  // Model / Mode & Thinking Level selector (Gemini Periodic Table / Classic & ChatGPT)
  // ---------------------------------------------------------------------------
  const GEMINI_MODEL_SWITCHER_SELECTORS = [
    '[data-test-id="bard-mode-menu-button"]',
    'button.input-area-switch',
    'bard-mode-switcher button',
    'button[aria-label*="模式选择器"]',
    'button[aria-label*="mode picker" i]',
  ];

  const CHATGPT_MODEL_SWITCHER_SELECTORS = [
    'button[data-testid="model-switcher-dropdown-button"]',
    '[data-testid="model-switcher-dropdown-button"]',
    'button[aria-label*="Model selector" i]',
    'button[aria-label*="切换模型"]',
    'button[aria-label*="模型选择器"]',
  ];

  const MODEL_ALIAS_GROUPS = [
    ['fast', 'flash', '快速'],
    ['thinking', 'think', '思考', '推理'],
    ['pro', '专业'],
    ['neon'],
    ['carbon'],
    ['hydrogen'],
  ];

  const THINKING_LEVEL_ALIAS_GROUPS = [
    ['off', 'none', 'disable', 'disabled', '关闭', '无', '不思考'],
    ['minimal', 'min', 'lowest', '最低', '极低'],
    ['low', 'light', '低', '轻度', '较快'],
    ['medium', 'med', 'mid', 'moderate', 'balanced', 'standard', 'default', 'normal', '中', '中等', '标准', '均衡', '默认'],
    ['high', 'deep', 'max', 'maximum', 'extended', 'heavy', '高', '深度', '最高', '强'],
    ['auto', 'dynamic', '自动', '动态'],
  ];

  const THINKING_TRIGGER_RE = /(思考等级|思考程度|思考深度|推理等级|推理深度|thinking\s*level|thinking\s*effort|reasoning\s*effort|reasoning\s*level|thinking\s*budget)/i;

  function findModelSwitcherButton() {
    const selectors = currentProvider() === 'chatgpt'
      ? CHATGPT_MODEL_SWITCHER_SELECTORS
      : GEMINI_MODEL_SWITCHER_SELECTORS;
    for (const sel of selectors) {
      let els = [];
      try { els = Array.from(document.querySelectorAll(sel)); } catch (_) { els = []; }
      const visible = els.filter(isVisible);
      if (visible.length) return visible[0];
    }
    return null;
  }

  function getActiveModelName(btn) {
    const el = btn || findModelSwitcherButton();
    if (!el) return null;
    const text = normText(el.innerText || el.textContent || '');
    if (text) return text.slice(0, 80);
    const aria = normText(el.getAttribute('aria-label') || '');
    const m = aria.match(/[“"「]([^”"」]{1,60})[”"」]/);
    if (m && m[1]) return m[1].trim();
    return aria ? aria.slice(0, 80) : null;
  }

  function expandAliases(requested, groups) {
    const q = normText(requested).toLowerCase();
    if (!q) return [];
    const tokens = new Set([q]);
    for (const group of groups) {
      if (group.some((k) => q === k || (k.length >= 2 && q.includes(k)))) {
        for (const k of group) tokens.add(k);
      }
    }
    return Array.from(tokens);
  }

  function expandModelAliases(requested) {
    return expandAliases(requested, MODEL_ALIAS_GROUPS);
  }

  function expandThinkingAliases(requested) {
    return expandAliases(requested, THINKING_LEVEL_ALIAS_GROUPS);
  }

  function modelMatchScore(candidateText, requested) {
    const cand = normText(candidateText).toLowerCase();
    const q = normText(requested).toLowerCase();
    if (!cand || !q) return 0;
    if (cand === q) return 100;
    if (cand.startsWith(q + ' ') || cand.startsWith(q + '\n') || cand.startsWith(q + '(') || cand.startsWith(q + '（')) return 92;
    const lines = cand.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    if (lines.some((l) => l === q)) return 90;
    if (cand.includes(q)) return 80;
    const aliases = expandModelAliases(q);
    for (const alias of aliases) {
      if (alias === q) continue;
      if (cand === alias || lines.some((l) => l === alias)) return 75;
      if (cand.includes(alias)) return 65;
    }
    return 0;
  }

  function thinkingLevelMatchScore(candidateText, requested) {
    const cand = normText(candidateText).toLowerCase();
    const q = normText(requested).toLowerCase();
    if (!cand || !q) return 0;
    if (THINKING_TRIGGER_RE.test(cand) && !expandThinkingAliases(q).some((a) => a.length >= 1 && cand.replace(THINKING_TRIGGER_RE, '').includes(a))) {
      return 0;
    }
    const lines = cand.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    const firstLine = lines[0] || cand;
    const aliases = expandThinkingAliases(q);
    let best = 0;
    for (const alias of aliases) {
      if (!alias) continue;
      const isExactQuery = alias === q;
      if (cand === alias || firstLine === alias) {
        best = Math.max(best, isExactQuery ? 100 : 95);
        continue;
      }
      if (lines.some((l) => l === alias)) {
        best = Math.max(best, isExactQuery ? 92 : 88);
        continue;
      }
      const isCjkSingle = alias.length === 1 && /[\u4e00-\u9fff]/.test(alias);
      if (isCjkSingle) {
        if (firstLine.startsWith(alias) && (firstLine.length <= 4 || /^[\u4e00-\u9fff](?:思考|等级|程度|深度|\s|\(|（)/.test(firstLine))) {
          best = Math.max(best, 85);
        } else if (lines.some((l) => l.length <= 6 && l.includes(alias))) {
          best = Math.max(best, 72);
        }
      } else {
        const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const wordRe = /^[a-z0-9]+$/i.test(alias) ? new RegExp('(?:^|[^a-z0-9])' + escaped + '(?:$|[^a-z0-9])', 'i') : null;
        if (firstLine.startsWith(alias + ' ') || firstLine.startsWith(alias + '(') || firstLine.startsWith(alias + '（')) {
          best = Math.max(best, isExactQuery ? 90 : 84);
        } else if (wordRe ? wordRe.test(firstLine) : firstLine.includes(alias)) {
          best = Math.max(best, isExactQuery ? 82 : 76);
        } else if (wordRe ? wordRe.test(cand) : cand.includes(alias)) {
          best = Math.max(best, isExactQuery ? 70 : 65);
        }
      }
    }
    return best;
  }

  function extractThinkingLevelFromButtonLabel(buttonText) {
    const t = normText(buttonText);
    if (!t) return null;
    // Gemini displays e.g. "Neon 高", "Neon 中", "Neon 低", "Neon High", "Neon Medium", "Neon Low"
    const m = t.match(/(?:^|\s)(高|中|低|最低|自动|high|medium|low|minimal|auto)(?:\s|$)/i);
    return m && m[1] ? m[1].trim() : null;
  }

  function isItemSelected(el) {
    if (!el) return false;
    if (el.getAttribute('aria-checked') === 'true') return true;
    if (el.getAttribute('aria-selected') === 'true') return true;
    if (el.getAttribute('aria-pressed') === 'true') return true;
    if (el.getAttribute('aria-current') && el.getAttribute('aria-current') !== 'false') return true;
    if (el.checked === true) return true;
    // Note: intentionally exclude `.active` because Gemini gem-menu-item uses `.active` for hover/focus!
    const cls = String(el.className || '');
    if (/(?:^|\s)(?:selected|is-selected|checked|mat-button-toggle-checked|mat-mdc-radio-checked|mdc-list-item--selected)(?:\s|$)/i.test(cls)) {
      return true;
    }
    try {
      const checkIcon = el.querySelector('mat-icon[fonticon="check"], mat-icon[data-mat-icon-name="check"], mat-icon[fonticon="check_circle"], mat-icon[fonticon="radio_button_checked"]');
      if (checkIcon && isVisible(checkIcon)) return true;
    } catch (_) { /* ignore */ }
    return false;
  }

  function getVisibleOverlayContainers() {
    const sels = [
      '.cdk-overlay-pane',
      '[data-radix-popper-content-wrapper]',
      '[role="menu"]',
      '[role="listbox"]',
      '[role="dialog"]',
    ];
    const seen = new Set();
    const out = [];
    for (const s of sels) {
      let els = [];
      try { els = Array.from(document.querySelectorAll(s)); } catch (_) { els = []; }
      for (const el of els) {
        if (seen.has(el) || !isVisible(el)) continue;
        seen.add(el);
        out.push(el);
      }
    }
    return out;
  }

  function findOverlayInteractiveItems(excludeEl) {
    const itemSel = [
      'button',
      '[role="menuitem"]',
      '[role="menuitemradio"]',
      '[role="menuitemcheckbox"]',
      '[role="option"]',
      '[role="radio"]',
      '[role="tab"]',
      '[role="switch"]',
      'mat-button-toggle',
      'mat-radio-button',
      'input[type="radio"]',
      '[data-test-id][tabindex]',
      '[tabindex="0"]',
    ].join(', ');

    const containers = getVisibleOverlayContainers();
    const raw = [];
    const seen = new Set();

    for (const container of containers) {
      let els = [];
      try { els = Array.from(container.querySelectorAll(itemSel)); } catch (_) { els = []; }
      for (const el of els) {
        if (el === excludeEl || seen.has(el) || !isVisible(el)) continue;
        seen.add(el);
        const text = normText(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '');
        if (!text || text.length > 320) continue;
        let primaryLabel = '';
        try {
          const lblEl = el.querySelector('.label, .menu-text, .gem-menu-item-label');
          if (lblEl) primaryLabel = normText(lblEl.innerText || lblEl.textContent || '');
        } catch (_) { /* ignore */ }
        raw.push({
          el,
          text,
          primaryLabel: primaryLabel || undefined,
          ariaLabel: normText(el.getAttribute('aria-label') || '') || undefined,
          role: el.getAttribute('role') || undefined,
          testId: el.getAttribute('data-test-id') || el.getAttribute('data-testid') || undefined,
          tag: el.tagName.toLowerCase(),
          disabled: isDisabled(el),
          selected: isItemSelected(el),
        });
      }
    }

    // Prefer leaf-most interactive elements so outer popover wrappers don't shadow actual cards/buttons.
    const out = raw.filter((item) => {
      const childCount = raw.filter((other) => other.el !== item.el && item.el.contains(other.el)).length;
      if (childCount >= 2) return false;
      if (childCount === 1 && item.tag !== 'button' && !item.role && !item.testId) return false;
      return true;
    });
    return out;
  }

  function findVisibleOverlaySliders() {
    const containers = getVisibleOverlayContainers();
    const out = [];
    const seen = new Set();
    for (const c of containers) {
      let els = [];
      try { els = Array.from(c.querySelectorAll('input[type="range"], [role="slider"]')); } catch (_) { els = []; }
      for (const el of els) {
        if (seen.has(el) || !isVisible(el) || isDisabled(el)) continue;
        seen.add(el);
        out.push(el);
      }
    }
    return out;
  }

  function hasOpenOverlay() {
    return getVisibleOverlayContainers().some((c) => {
      const txt = normText(c.innerText || c.textContent || '');
      return txt.length > 0;
    });
  }

  async function closeOverlays(switcher) {
    for (let i = 0; i < 3; i++) {
      if (!hasOpenOverlay()) return;
      try {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
        document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
      } catch (_) { /* ignore */ }
      await sleep(160);
    }
    if (hasOpenOverlay()) {
      const backdrop = document.querySelector('.cdk-overlay-backdrop');
      if (backdrop && isVisible(backdrop)) {
        try { backdrop.click(); } catch (_) { /* ignore */ }
        await sleep(160);
      }
    }
    if (hasOpenOverlay() && switcher) {
      try { switcher.click(); } catch (_) { /* ignore */ }
      await sleep(160);
    }
  }

  async function openModelMenu(switcher) {
    if (!hasOpenOverlay()) {
      try { switcher.click(); } catch (e) {
        throw new BridgeError('MODEL_SWITCH_FAILED', '点击模型选择器失败: ' + String((e && e.message) || e));
      }
    }
    let items = [];
    const openStart = now();
    while (now() - openStart < 3000) {
      await sleep(randInt(140, 220));
      items = findOverlayInteractiveItems(switcher);
      if (items.length > 0) {
        // Wait briefly for any Angular/Radix staggered animation to finish rendering sibling cards.
        await sleep(220);
        items = findOverlayInteractiveItems(switcher);
        break;
      }
    }
    return items;
  }

  async function applySliderThinkingLevel(slider, requestedLevel) {
    const aliases = expandThinkingAliases(requestedLevel);
    const tierOrder = ['off', 'minimal', 'low', 'medium', 'high'];
    let tierIdx = -1;
    for (let i = 0; i < tierOrder.length; i++) {
      if (aliases.includes(tierOrder[i])) { tierIdx = i; break; }
    }
    if (tierIdx === -1) return null;

    if (slider.tagName === 'INPUT' && slider.type === 'range') {
      const min = Number(slider.min !== '' ? slider.min : 0);
      const max = Number(slider.max !== '' ? slider.max : 2);
      const step = Number(slider.step && slider.step !== 'any' ? slider.step : 1) || 1;
      const steps = Math.max(1, Math.round((max - min) / step));
      let ratio = 0.5;
      if (tierIdx <= 1) ratio = 0;
      else if (tierIdx === 2) ratio = steps >= 3 ? 1 / steps : 0;
      else if (tierIdx === 3) ratio = 0.5;
      else ratio = 1;
      const targetVal = min + Math.round(ratio * steps) * step;
      const prevVal = Number(slider.value);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(slider, String(targetVal));
      else slider.value = String(targetVal);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(250);
      return {
        requested: requestedLevel,
        activeThinkingLevel: String(slider.getAttribute('aria-valuetext') || targetVal),
        previousValue: prevVal,
        targetValue: targetVal,
        method: 'rangeInput',
        switched: prevVal !== targetVal,
      };
    }

    // ARIA slider fallback using Home / End / ArrowRight
    const min = Number(slider.getAttribute('aria-valuemin') || 0);
    const max = Number(slider.getAttribute('aria-valuemax') || 2);
    const steps = Math.max(1, Math.round(max - min));
    let targetStep = Math.round(steps / 2);
    if (tierIdx <= 1) targetStep = 0;
    else if (tierIdx === 2) targetStep = steps >= 3 ? 1 : 0;
    else if (tierIdx === 4) targetStep = steps;

    slider.focus();
    const fireKey = (key, keyCode) => {
      slider.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, keyCode, bubbles: true, cancelable: true }));
      slider.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, keyCode, bubbles: true, cancelable: true }));
    };
    if (targetStep === 0) {
      fireKey('Home', 36);
    } else if (targetStep === steps) {
      fireKey('End', 35);
    } else {
      fireKey('Home', 36);
      await sleep(100);
      for (let s = 0; s < targetStep; s++) {
        fireKey('ArrowRight', 39);
        await sleep(80);
      }
    }
    await sleep(250);
    return {
      requested: requestedLevel,
      activeThinkingLevel: String(slider.getAttribute('aria-valuetext') || slider.getAttribute('aria-valuenow') || requestedLevel),
      method: 'ariaSlider',
      switched: true,
    };
  }

  async function selectThinkingLevelInOpenMenu(switcher, requestedLevel, activeModel) {
    const req = normText(requestedLevel);
    if (!req) return { requested: null, activeThinkingLevel: null, switched: false };

    // Fast path: if the mode switcher button already shows the requested thinking level (e.g. "Neon 高"), skip clicking!
    const btnThinking = extractThinkingLevelFromButtonLabel(getActiveModelName(switcher));
    if (btnThinking && thinkingLevelMatchScore(btnThinking, req) >= 80) {
      return {
        requested: req,
        activeThinkingLevel: btnThinking,
        switched: false,
        alreadySelected: true,
      };
    }

    let items = await openModelMenu(switcher);

    const findBestThinkingItem = (list) => {
      let best = null;
      for (const item of list) {
        if (item.disabled) continue;
        // Skip the submenu trigger button itself (e.g. "思考等级")
        const isTrigger = THINKING_TRIGGER_RE.test(item.text) && item.text.length <= 40;
        if (isTrigger) continue;
        // Prefer matching primaryLabel (e.g. "高" / "中" / "低") so sublabels like "深度适中" never collide with "high/深度".
        const primaryScore = item.primaryLabel ? thinkingLevelMatchScore(item.primaryLabel, req) : 0;
        const score = primaryScore > 0 ? primaryScore : thinkingLevelMatchScore(item.text, req);
        if (score > 0 && (!best || score > best.score)) {
          best = { ...item, score };
        }
      }
      return best;
    };

    // 1) If a nested thinking-level trigger (e.g. "思考等级" / "Thinking level") exists in the primary menu,
    //    ALWAYS open that submenu first and match strictly within the newly revealed submenu items!
    let best = null;
    const trigger = items.find((item) => !item.disabled && (
      THINKING_TRIGGER_RE.test(item.text) ||
      (item.ariaLabel && THINKING_TRIGGER_RE.test(item.ariaLabel))
    ));
    if (trigger) {
      const beforeEls = new Set(items.map((i) => i.el));
      try {
        trigger.el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        trigger.el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        trigger.el.click();
      } catch (e) {
        await closeOverlays(switcher);
        throw new BridgeError('THINKING_LEVEL_SWITCH_FAILED', '点击思考等级入口失败: ' + String((e && e.message) || e));
      }

      const subStart = now();
      let subItems = [];
      while (now() - subStart < 2500) {
        await sleep(randInt(160, 240));
        const allNow = findOverlayInteractiveItems(switcher);
        const fresh = allNow.filter((x) => !beforeEls.has(x.el) && x.el !== trigger.el);
        if (fresh.length > 0 || findVisibleOverlaySliders().length > 0) {
          await sleep(180);
          const settled = findOverlayInteractiveItems(switcher);
          subItems = settled.filter((x) => !beforeEls.has(x.el) && x.el !== trigger.el);
          items = settled;
          break;
        }
        items = allNow;
      }
      best = findBestThinkingItem(subItems);
    } else {
      // No nested trigger: check if thinking level options are directly visible in the opened popover.
      best = findBestThinkingItem(items);
    }

    // 3) If a matching thinking option button/radio/menuitem was found, select it.
    if (best) {
      if (best.selected) {
        await closeOverlays(switcher);
        return {
          requested: req,
          activeThinkingLevel: best.text.slice(0, 80),
          matchedOption: best.text.slice(0, 80),
          switched: false,
          alreadySelected: true,
        };
      }
      try { best.el.click(); } catch (e) {
        await closeOverlays(switcher);
        throw new BridgeError('THINKING_LEVEL_SWITCH_FAILED', '点击思考等级选项失败: ' + String((e && e.message) || e));
      }
      await sleep(randInt(260, 480));
      await closeOverlays(switcher);
      return {
        requested: req,
        activeThinkingLevel: best.text.slice(0, 80),
        matchedOption: best.text.slice(0, 80),
        switched: true,
      };
    }

    // 4) Fallback: check for a visible range slider inside the overlay.
    const sliders = findVisibleOverlaySliders();
    if (sliders.length > 0) {
      const sliderRes = await applySliderThinkingLevel(sliders[0], req);
      await closeOverlays(switcher);
      if (sliderRes) return sliderRes;
    }

    await closeOverlays(switcher);
    throw new BridgeError('THINKING_LEVEL_NOT_FOUND', '未在思考等级菜单中找到匹配选项: ' + req, {
      requested: req,
      activeModel: activeModel || getActiveModelName(),
      availableOptions: items.map((i) => i.text.slice(0, 80)).slice(0, 20),
    });
  }

  async function selectModelAndThinking(requestedModel, requestedThinkingLevel) {
    const reqModel = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    const reqThinking = typeof requestedThinkingLevel === 'string' ? requestedThinkingLevel.trim() : '';
    const switcher = findModelSwitcherButton();
    const current = getActiveModelName(switcher);

    if (!reqModel && !reqThinking) {
      return {
        activeModel: current,
        activeThinkingLevel: null,
        modelSwitch: { requested: null, activeModel: current, switched: false },
        thinkingSwitch: { requested: null, activeThinkingLevel: null, switched: false },
      };
    }

    if (!switcher) {
      throw new BridgeError('MODEL_SWITCHER_NOT_FOUND', '未找到模型选择器按钮，无法切换模型或思考等级', {
        provider: currentProvider(), requestedModel: reqModel || null, requestedThinkingLevel: reqThinking || null,
      });
    }

    let modelSwitch = { requested: reqModel || null, activeModel: current, switched: false };
    if (reqModel) {
      if (current && modelMatchScore(current, reqModel) >= 65) {
        modelSwitch = { requested: reqModel, activeModel: current, switched: false, alreadySelected: true };
      } else {
        const items = await openModelMenu(switcher);
        let best = null;
        for (const item of items) {
          if (item.disabled) continue;
          if (THINKING_TRIGGER_RE.test(item.text) && item.text.length <= 40) continue;
          const score = modelMatchScore(item.text, reqModel);
          if (score > 0 && (!best || score > best.score)) {
            best = { ...item, score };
          }
        }
        if (!best) {
          await closeOverlays(switcher);
          throw new BridgeError('MODEL_NOT_FOUND', '未在模型列表中找到匹配的模型: ' + reqModel, {
            requested: reqModel,
            currentModel: current,
            availableOptions: items.map((i) => i.text.slice(0, 80)).slice(0, 20),
          });
        }
        try { best.el.click(); } catch (e) {
          await closeOverlays(switcher);
          throw new BridgeError('MODEL_SWITCH_FAILED', '点击目标模型项失败: ' + String((e && e.message) || e));
        }
        await sleep(randInt(300, 550));
        const after = getActiveModelName() || best.text.slice(0, 80);
        modelSwitch = {
          requested: reqModel,
          previousModel: current,
          activeModel: after,
          matchedOption: best.text.slice(0, 80),
          switched: true,
        };
      }
    }

    let thinkingSwitch = { requested: reqThinking || null, activeThinkingLevel: null, switched: false };
    if (reqThinking) {
      thinkingSwitch = await selectThinkingLevelInOpenMenu(switcher, reqThinking, modelSwitch.activeModel);
    } else if (hasOpenOverlay()) {
      await closeOverlays(switcher);
    }

    const finalModel = getActiveModelName() || modelSwitch.activeModel;
    return {
      activeModel: finalModel,
      activeThinkingLevel: thinkingSwitch.activeThinkingLevel || null,
      modelSwitch,
      thinkingSwitch,
    };
  }

  async function probeModelMenuDetails() {
    const switcher = findModelSwitcherButton();
    if (!switcher) return { found: false, reason: 'switcher_not_found' };
    const beforeModel = getActiveModelName(switcher);
    const items = await openModelMenu(switcher);
    const overlayHtml = getVisibleOverlayContainers()
      .map((c) => (c.outerHTML || '').slice(0, 2500))
      .join('\n---\n')
      .slice(0, 5000);

    const summaryOf = (list) => list.slice(0, 30).map((i) => ({
      tag: i.tag,
      role: i.role,
      testId: i.testId,
      ariaLabel: i.ariaLabel,
      text: i.text.slice(0, 120),
      selected: i.selected,
      disabled: i.disabled,
    }));

    const result = {
      found: true,
      activeModel: beforeModel,
      items: summaryOf(items),
      sliderCount: findVisibleOverlaySliders().length,
      overlayHtmlPreview: overlayHtml,
      thinkingSubmenu: null,
    };

    const trigger = items.find((i) => !i.disabled && (
      THINKING_TRIGGER_RE.test(i.text) || (i.ariaLabel && THINKING_TRIGGER_RE.test(i.ariaLabel))
    ));
    if (trigger) {
      const beforeEls = new Set(items.map((i) => i.el));
      try {
        trigger.el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        trigger.el.click();
      } catch (_) { /* ignore */ }
      await sleep(450);
      const afterItems = findOverlayInteractiveItems(switcher);
      const fresh = afterItems.filter((i) => !beforeEls.has(i.el) && i.el !== trigger.el);
      const subHtml = getVisibleOverlayContainers()
        .map((c) => (c.outerHTML || '').slice(0, 2500))
        .join('\n---\n')
        .slice(0, 5000);
      result.thinkingSubmenu = {
        triggerText: trigger.text.slice(0, 80),
        freshItems: summaryOf(fresh),
        allItems: summaryOf(afterItems),
        sliderCount: findVisibleOverlaySliders().length,
        overlayHtmlPreview: subHtml,
      };
    }

    await closeOverlays(switcher);
    return result;
  }

  // ---------------------------------------------------------------------------
  // Multimodal attachment upload (file input + paste/drop fallback)
  // ---------------------------------------------------------------------------
  function base64ToFile(att) {
    const b64 = String((att && att.dataBase64) || '');
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], String((att && att.name) || 'attachment'), {
      type: String((att && att.mimeType) || 'application/octet-stream'),
      lastModified: Date.now(),
    });
  }

  function findBestFileInput(editor, wantMultiple) {
    const all = Array.from(document.querySelectorAll('input[type="file"]')).filter((el) => el.isConnected && !el.disabled);
    if (!all.length) return null;
    const scope = editor && (editor.closest('form, input-area-v2, input-area, .input-area, main') || editor.parentElement);
    all.sort((a, b) => {
      let sa = 0; let sb = 0;
      if (scope && scope.contains(a)) sa += 4;
      if (scope && scope.contains(b)) sb += 4;
      if (wantMultiple && a.multiple) sa += 2;
      if (wantMultiple && b.multiple) sb += 2;
      return sb - sa;
    });
    return all[0];
  }

  function hasActiveUploadIndicator() {
    const sel = '[role="progressbar"], mat-progress-spinner, mat-progress-bar, [aria-label*="uploading" i], [aria-label*="上传中"]';
    try {
      return Array.from(document.querySelectorAll(sel)).some(isVisible);
    } catch (_) {
      return false;
    }
  }

  async function uploadAttachments(editor, attachments) {
    if (!Array.isArray(attachments) || !attachments.length) return [];
    const files = attachments.map(base64ToFile);
    const results = [];
    const fileInput = findBestFileInput(editor, files.length > 1);

    if (fileInput) {
      if (fileInput.multiple || files.length === 1) {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(f);
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        for (const f of files) results.push({ name: f.name, size: f.size, type: f.type, method: 'fileInput' });
      } else {
        for (const f of files) {
          const dt = new DataTransfer();
          dt.items.add(f);
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('input', { bubbles: true }));
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          results.push({ name: f.name, size: f.size, type: f.type, method: 'fileInputSequential' });
          await sleep(randInt(400, 700));
        }
      }
    } else if (editor) {
      // Fallback when no <input type="file"> is mounted in DOM: dispatch paste + drop with DataTransfer.
      editor.focus();
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(f);
      let dispatched = 'paste';
      try {
        const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        editor.dispatchEvent(pasteEv);
      } catch (_) {
        dispatched = 'drop';
        const dropTarget = editor.closest('form, input-area-v2, input-area, .input-area, main') || editor;
        dropTarget.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
        dropTarget.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        dropTarget.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      }
      for (const f of files) results.push({ name: f.name, size: f.size, type: f.type, method: dispatched });
    } else {
      throw new BridgeError('UPLOAD_FAILED', '页面未找到文件输入框或编辑器，无法上传附件');
    }

    // Give the page time to process uploads and wait for any upload progress bar to finish.
    await sleep(randInt(900, 1500));
    const uploadWaitStart = now();
    while (now() - uploadWaitStart < 15000 && hasActiveUploadIndicator()) {
      await sleep(300);
    }
    return results;
  }

  // ---------------------------------------------------------------------------
  // Prompting
  // ---------------------------------------------------------------------------
  async function insertPrompt(editor, prompt) {
    editor.focus();
    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      const proto = editor.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(editor, prompt);
      else editor.value = prompt;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(randInt(90, 180));
      return { method: 'textareaValue', writtenLength: String(editor.value || '').length };
    }
    try {
      const range = document.createRange();
      range.selectNodeContents(editor);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) { /* ignore */ }

    let method = 'execCommand';
    try { document.execCommand('insertText', false, prompt); } catch (_) { /* ignore */ }
    await sleep(randInt(90, 180));
    let cur = editor.innerText || editor.textContent || '';
    let ok = normText(cur).includes(normText(prompt));

    if (!ok) {
      // Second attempt: clear with delete then insert again (handles editors that ignore first insert).
      try {
        document.execCommand('selectAll', false);
        document.execCommand('delete', false);
      } catch (_) { /* ignore */ }
      try { document.execCommand('insertText', false, prompt); } catch (_) { /* ignore */ }
      await sleep(randInt(110, 220));
      cur = editor.innerText || editor.textContent || '';
      ok = normText(cur).includes(normText(prompt));
    }

    if (!ok) {
      // Last-resort fallback: direct DOM write + input event. Works for plain contenteditable.
      method = 'domFallback';
      editor.textContent = prompt;
      try {
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: false, inputType: 'insertText', data: prompt }));
      } catch (_) {
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await sleep(randInt(110, 220));
      cur = editor.innerText || editor.textContent || '';
      ok = normText(cur).includes(normText(prompt));
    }

    if (!ok) {
      throw new BridgeError('INPUT_FAILED', '未能把文本写入 Gemini 输入框（编辑器内容与 prompt 不一致）', {
        editor: describe(editor), gotPreview: String(cur).slice(0, 120),
      });
    }
    return { method, writtenLength: cur.length };
  }

  function pressEnter(editor) {
    try { editor.focus(); } catch (_) { /* ignore */ }
    const init = {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
      bubbles: true, cancelable: true, composed: true,
    };
    try {
      editor.dispatchEvent(new KeyboardEvent('keydown', init));
      editor.dispatchEvent(new KeyboardEvent('keypress', init));
      editor.dispatchEvent(new KeyboardEvent('keyup', init));
    } catch (_) { /* ignore */ }
  }

  async function askInner(payload) {
    const prompt = String(payload && payload.prompt != null ? payload.prompt : '');
    const timeoutMs = Math.min(1200000, Math.max(5000, Number(payload && payload.timeoutMs) || 180000));
    // Default to reusing the current conversation to avoid creating excessive one-off chats.
    const newChat = !!(payload && payload.newChat === true);
    const stableMs = Math.min(10000, Math.max(400, Number(payload && payload.stableMs) || 1200));
    const doneMarker = (payload && typeof payload.doneMarker === 'string') ? payload.doneMarker : '';
    const toolGapMs = Math.min(60000, Math.max(3000, Number(payload && payload.toolGapMs) || 15000));
    const t0 = now();
    const overallDeadline = t0 + timeoutMs;

    if (!prompt.trim()) throw new BridgeError('EMPTY_PROMPT', 'prompt 为空');

    // 1) If a previous generation is still running, wait for it to finish.
    {
      const waitStart = now();
      while (findStopButtons().length > 0) {
        if (now() - waitStart > Math.min(timeoutMs, 180000)) {
          throw new BridgeError('BUSY', '页面正在生成上一条回复，等待超时');
        }
        await sleep(300);
      }
    }

    // 2) Optionally start a fresh chat so previous context does not pollute the answer.
    let newChatClicked = false;
    if (newChat) {
      let btn = null;
      const waitBtnStart = now();
      while (now() - waitBtnStart < 2500) {
        const list = findNewChatButtons();
        if (list.length) { btn = list[0]; break; }
        // Editor not ready yet -> page probably still loading.
        if (findEditor()) break;
        await sleep(200);
      }
      if (btn) {
        const before = getResponseElements();
        try {
          btn.click();
          newChatClicked = true;
        } catch (_) { /* ignore */ }
        const start = now();
        while (now() - start < 6000) {
          await sleep(200);
          const cur = getResponseElements();
          const ed = findEditor();
          const reset = before.length === 0 || cur.length === 0 || cur[0] !== before[0];
          if (reset && ed && isEditorEmpty(ed)) break;
        }
        await sleep(randInt(250, 600));
      }
    }

    // 3) Wait for the prompt box.
    let editor = null;
    {
      const start = now();
      while (now() - start < Math.min(20000, Math.max(3000, overallDeadline - now()))) {
        editor = findEditor();
        if (editor) break;
        await sleep(randInt(250, 600));
      }
    }
    if (!editor) {
      throw new BridgeError('NO_EDITOR', '未找到 Gemini 输入框（可能未登录、页面未加载完成或前端已改版）', {
        url: location.href, title: document.title, probe: probe(),
      });
    }

    const baseline = new Set(getResponseElements());
    const newResponses = () => getResponseElements().filter((e) => !baseline.has(e));

    // 3.2) Optional model / mode & thinking level selection.
    const modelAndThinking = await selectModelAndThinking(
      payload && payload.model,
      payload && payload.thinkingLevel,
    );

    // 3.5) Optional multimodal file attachments upload.
    const uploadedAttachments = await uploadAttachments(editor, payload && payload.attachments);

    // 4) Insert the prompt text, then wait a randomized human-like interval before clicking send.
    const insertInfo = await insertPrompt(editor, prompt);
    const preSendDelayMs = randInt(400, 1200);
    await sleep(preSendDelayMs);

    // 5) Click the real send button once it is enabled.
    let clicked = false;
    {
      const start = now();
      while (now() - start < 3000) {
        const enabled = findSendCandidates().find((b) => !isDisabled(b));
        if (enabled) {
          try { enabled.click(); clicked = true; } catch (_) { /* ignore */ }
          break;
        }
        await sleep(randInt(80, 150));
      }
    }

    // 6) Confirm the message was accepted; fall back to a synthetic Enter key if needed.
    const accepted = () => {
      const curEditor = findEditor() || editor;
      return findStopButtons().length > 0 || newResponses().length > 0 || (curEditor && isEditorEmpty(curEditor));
    };
    let acceptedOk = false;
    let enterTried = false;
    {
      const start = now();
      while (now() - start < 12000 && now() < overallDeadline) {
        if (accepted()) { acceptedOk = true; break; }
        if (!enterTried && now() - start > 2500) {
          enterTried = true;
          pressEnter(findEditor() || editor);
        }
        await sleep(150);
      }
      // Re-check once after loop exit in case a background-tab throttled sleep crossed the deadline.
      if (!acceptedOk && accepted()) acceptedOk = true;
    }
    if (!acceptedOk && !clicked) {
      enterTried = true;
      pressEnter(findEditor() || editor);
      const start = now();
      while (now() - start < 5000 && now() < overallDeadline) {
        if (accepted()) { acceptedOk = true; break; }
        await sleep(150);
      }
      if (!acceptedOk && accepted()) acceptedOk = true;
    }
    if (!acceptedOk) {
      throw new BridgeError('SEND_FAILED', '未能确认消息已发出（发送按钮不可用或页面结构已变化）', {
        clicked, enterTried, insertMethod: insertInfo.method, probe: probe(),
      });
    }

    // 7) Wait for the new response to appear, stream, and settle.
    let lastText = '';
    let lastChangeAt = 0;
    let firstSeenAt = 0;
    let lastMarkerSeen = false;
    const debug = (payload && payload.debug) ? { samples: [], snapshots: [] } : null;
    let dbgLastSnap = 0;
    // Clicking is done by the persistent watcher (autoAllowWatchScan). ask() only refuses to
    // settle while a pending "始终允许" prompt is waiting for the watcher to click it, and gives
    // the page a short grace period after an auto click so the continuation is awaited.
    const autoAllowSuppressed = !!(payload && payload.autoAllow === false);
    for (;;) {
      const fresh = newResponses();
      const stopsNow = findStopButtons();
      const stopNow = stopsNow.length > 0;
      const tNow = now();
      const pendingAlways = autoAllowSuppressed ? null : findPendingAutoAllowControl();
      if (debug) {
        if (debug.samples.length < 800) {
          debug.samples.push({
            t: tNow - t0, stop: stopsNow.length, stopLabels: stopsNow.map(labelOf).slice(0, 3),
            fresh: fresh.length, textLen: fresh.length ? extractResponseText(fresh[fresh.length - 1]).length : 0,
          });
        }
        if (tNow - dbgLastSnap >= 1000 && debug.snapshots.length < 16) {
          dbgLastSnap = tNow;
          debug.snapshots.push({
            t: tNow - t0,
            areaButtons: inputAreaButtons(8),
            stopLike: stopLikeElements(),
            sendCandidates: findSendCandidates().slice(0, 3).map((b) => ({ ...describe(b), disabled: isDisabled(b), html: (b.outerHTML || '').slice(0, 420) })),
          });
        }
      }
      if (fresh.length) {
        const text = extractResponseText(fresh[fresh.length - 1]);
        if (text) {
          const t = now();
          if (!firstSeenAt) firstSeenAt = t;
          if (text !== lastText) { lastText = text; lastChangeAt = t; }
          const markerSeen = !!(doneMarker && text.includes(doneMarker));
          lastMarkerSeen = markerSeen;
          const autoAllowQuiet = autoAllowState.lastClickedAt === 0 || t - autoAllowState.lastClickedAt >= 4000;
          let settled;
          if (doneMarker) {
            if (markerSeen) {
              settled = !stopNow && !pendingAlways && t - lastChangeAt >= stableMs && t - firstSeenAt >= 500 && autoAllowQuiet;
            } else {
              settled = !stopNow && !pendingAlways && t - lastChangeAt >= toolGapMs && autoAllowQuiet;
            }
          } else {
            settled = !stopNow && !pendingAlways && t - lastChangeAt >= stableMs && t - firstSeenAt >= 500 && autoAllowQuiet;
          }
          if (settled) {
            return {
              text: lastText,
              provider: currentProvider(),
              activeModel: (modelAndThinking && modelAndThinking.activeModel) || getActiveModelName(),
              activeThinkingLevel: (modelAndThinking && modelAndThinking.activeThinkingLevel) || undefined,
              modelSwitch: (modelAndThinking && modelAndThinking.modelSwitch && modelAndThinking.modelSwitch.requested)
                ? modelAndThinking.modelSwitch
                : undefined,
              thinkingSwitch: (modelAndThinking && modelAndThinking.thinkingSwitch && modelAndThinking.thinkingSwitch.requested)
                ? modelAndThinking.thinkingSwitch
                : undefined,
              elapsedMs: now() - t0,
              url: location.href,
              title: document.title,
              newChat: newChatClicked,
              insertMethod: insertInfo.method,
              usedEnterFallback: enterTried && !clicked,
              uploadedAttachments,
              autoAllowed: autoAllowEventsSince(t0),
              doneMarkerSeen: markerSeen,
              debug: debug || undefined,
            };
          }
        }
      }
      if (now() > overallDeadline) {
        throw new BridgeError('TIMEOUT', '等待 Gemini 回复超时（' + timeoutMs + 'ms）', {
          partialText: lastText,
          doneMarkerSeen: lastMarkerSeen,
          url: location.href,
          title: document.title,
          autoAllowed: autoAllowEventsSince(t0),
          debug: debug || undefined,
        });
      }
      await sleep(randInt(260, 420));
    }
  }

  // Wrapper: `autoAllow:false` pauses the persistent watcher only for the duration of this ask.
  async function ask(payload) {
    const suppress = !!(payload && payload.autoAllow === false);
    if (suppress) autoAllowState.suppressCount += 1;
    try {
      return await askInner(payload);
    } finally {
      if (suppress) {
        autoAllowState.suppressCount = Math.max(0, autoAllowState.suppressCount - 1);
        if (autoAllowState.suppressCount === 0) requestAutoAllowScan();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Serialized command handling
  // ---------------------------------------------------------------------------
  let chain = Promise.resolve();
  function enqueueExclusive(fn) {
    const run = chain.then(fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  }
  function enqueueAsk(payload) {
    return enqueueExclusive(() => ask(payload));
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'gb-cmd') return;
    if (sender && sender.id && sender.id !== chrome.runtime.id) return;
    const { id, cmd, payload } = msg;
    let p;
    if (cmd === 'ping') {
      p = Promise.resolve({ pong: true, t: now(), url: location.href, provider: currentProvider(), version: '0.5.1' });
    } else if (cmd === 'probe') {
      if (payload && payload.probeModelMenu) {
        p = enqueueExclusive(async () => {
          const base = probe();
          base.modelMenu = await probeModelMenuDetails();
          return base;
        });
      } else {
        p = Promise.resolve().then(() => probe());
      }
    } else if (cmd === 'ask') {
      p = enqueueAsk(payload || {});
    } else if (cmd === 'clickPermission') {
      p = enqueueExclusive(() => clickPermission(payload || {}));
    } else {
      p = Promise.reject(new BridgeError('UNKNOWN_COMMAND', 'unknown command: ' + cmd));
    }
    p.then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({
        ok: false,
        error: { code: (err && err.code) || 'ERROR', message: String((err && err.message) || err), data: err && err.data },
      }),
    );
    return true;
  });

  // Start the always-on watcher for this Gemini tab immediately (no ask needed).
  startAutoAllowWatcher();
})();
