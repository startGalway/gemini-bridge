'use strict';

// Gemini Bridge - content script (runs inside the real provider tab's isolated world).
// Supports 6 web providers: gemini, chatgpt, claude, deepseek, kimi, grok.
// Responsibilities:
//   - declarative multi-provider DOM adapter resolution + locale-agnostic fallbacks
//   - locate the prompt editor, switch model / thinkingLevel / input mode (Deep Research, Canvas, Web Search)
//   - upload multimodal attachments & write prompt with real editing commands
//   - stream real-time progress + thoughtSummary telemetry to background service worker
//   - auto-confirm tool permissions & Deep Research plan cards (or surface interactiveCard on NEEDS_INPUT / NEEDS_APPROVAL)
//   - classify quota / model-cap / auth / CAPTCHA UI states & score /probe health
//   - high-fidelity HTML-to-Markdown conversion (preserving code fences & indentation, links, headings, lists, pipe tables)
//   - extract structured citations, code/Canvas artifacts, and generated images

(() => {
  if (globalThis.__geminiBridgeInjected) return;
  globalThis.__geminiBridgeInjected = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const now = () => Date.now();

  // ---------------------------------------------------------------------------
  // Declarative 6-Provider Adapter Registry
  // ---------------------------------------------------------------------------
  const PROVIDER_ADAPTERS = {
    gemini: {
      name: 'gemini',
      label: 'Gemini',
      hosts: ['gemini.google.com'],
      editorSelectors: [
        'rich-textarea .ql-editor[contenteditable="true"]',
        'rich-textarea [contenteditable="true"]',
        'div.ql-editor[contenteditable="true"]',
        '[contenteditable="true"][role="textbox"]',
        'div[contenteditable="true"]',
        '[contenteditable="true"]',
      ],
      responseSelectors: [
        'model-response',
        'message-content.model-response-text',
        'message-content',
        '.response-container-content',
      ],
      markdownSelectors: ['.markdown'],
      thoughtSelectors: [
        'model-thoughts',
        '.thoughts',
        '.thought-container',
        '[data-test-id*="thought" i]',
      ],
      modelSwitcherSelectors: [
        '[data-test-id="bard-mode-menu-button"]',
        'button.input-area-switch',
        'bard-mode-switcher button',
        'button[aria-label*="模式选择器"]',
        'button[aria-label*="模式選擇器"]',
        'button[aria-label*="mode picker" i]',
        'button[aria-label*="model" i][aria-haspopup]',
      ],
      newChatSelectors: [
        '[data-test-id="new-chat-button"]',
        'button[aria-label="New chat"]',
        'a[aria-label="New chat"]',
      ],
      canvasSelectors: [
        '.side-panel',
        'immersive-panel',
        'canvas-panel',
        '[data-test-id*="immersive" i]',
      ],
    },
    chatgpt: {
      name: 'chatgpt',
      label: 'ChatGPT',
      hosts: ['chatgpt.com', 'chat.openai.com'],
      editorSelectors: [
        '#prompt-textarea[contenteditable="true"]',
        'div.ProseMirror#prompt-textarea',
        'div.ProseMirror[contenteditable="true"]',
        'textarea#prompt-textarea',
        '[contenteditable="true"][role="textbox"]',
        'div[contenteditable="true"]',
      ],
      responseSelectors: [
        '[data-message-author-role="assistant"]',
        'article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"]',
        '.agent-turn',
      ],
      markdownSelectors: ['.markdown', '.prose'],
      thoughtSelectors: [
        '[data-testid*="thought" i]',
        '.reasoning-block',
        'details',
      ],
      modelSwitcherSelectors: [
        'button[data-testid="model-switcher-dropdown-button"]',
        '[data-testid="model-switcher-dropdown-button"]',
        'button[aria-label*="Model selector" i]',
        'button[aria-label*="切换模型"]',
        'button[aria-label*="切換模型"]',
        'button[aria-label*="模型选择器"]',
      ],
      newChatSelectors: [
        '[data-testid="create-new-chat-button"]',
        'a[href="/"][aria-label*="New chat" i]',
      ],
      canvasSelectors: [
        '[data-testid*="canvas" i]',
        'section[aria-label*="Canvas" i]',
      ],
    },
    claude: {
      name: 'claude',
      label: 'Claude',
      hosts: ['claude.ai'],
      editorSelectors: [
        '[data-testid="chat-input"] div.ProseMirror[contenteditable="true"]',
        'fieldset div.ProseMirror[contenteditable="true"]',
        'div.ProseMirror[contenteditable="true"]',
        '[data-testid="chat-input"] [contenteditable="true"]',
        '[contenteditable="true"][role="textbox"]',
        'textarea[placeholder]',
        'div[contenteditable="true"]',
      ],
      responseSelectors: [
        '[data-testid="assistant-message"]',
        '.font-claude-message',
        '.font-claude-response',
        '[data-is-streaming] .font-claude-message',
      ],
      markdownSelectors: ['.font-claude-response-body', '.prose', '.markdown'],
      thoughtSelectors: [
        '[data-testid*="thinking" i]',
        '.thinking-block',
      ],
      modelSwitcherSelectors: [
        '[data-testid="model-selector-dropdown"]',
        'button[data-testid*="model-selector" i]',
        'button[aria-label*="Model" i][aria-haspopup]',
      ],
      newChatSelectors: [
        'a[href="/new"]',
        '[data-testid="new-chat"]',
        'button[aria-label*="New chat" i]',
      ],
      canvasSelectors: [
        '[data-testid*="artifact" i]',
        '.artifact-panel',
      ],
    },
    deepseek: {
      name: 'deepseek',
      label: 'DeepSeek',
      hosts: ['chat.deepseek.com'],
      editorSelectors: [
        'textarea#chat-input',
        'textarea[placeholder]',
        '[contenteditable="true"][role="textbox"]',
        'textarea',
        'div[contenteditable="true"]',
      ],
      responseSelectors: [
        '.fbb737a4',
        '[class*="assistant-message" i]',
        '.ds-markdown',
      ],
      markdownSelectors: ['.ds-markdown', '.markdown'],
      thoughtSelectors: [
        '.ds-think-content',
        '[class*="think-content" i]',
      ],
      modelSwitcherSelectors: [
        '[data-testid*="model" i]',
        'button[aria-label*="model" i]',
      ],
      newChatSelectors: [
        '[class*="new-chat" i]',
      ],
      canvasSelectors: [],
    },
    kimi: {
      name: 'kimi',
      label: 'Kimi',
      hosts: ['kimi.moonshot.cn', 'kimi.com', 'www.kimi.com'],
      hostSuffixes: ['.kimi.com'],
      editorSelectors: [
        '.chat-input-editor[contenteditable="true"]',
        '[data-lexical-editor="true"][contenteditable="true"]',
        'div.ProseMirror[contenteditable="true"]',
        '[contenteditable="true"][role="textbox"]',
        'textarea[placeholder]',
        'div[contenteditable="true"]',
      ],
      responseSelectors: [
        '.segment-assistant',
        '.chat-content-item-assistant',
        '[class*="segment-assistant" i]',
        '[class*="assistant-message" i]',
      ],
      markdownSelectors: ['.markdown-body', '.markdown', '.kimi-markdown'],
      thoughtSelectors: [
        '.thinking-box',
        '[class*="k1-think" i]',
        '[class*="thinking-content" i]',
      ],
      modelSwitcherSelectors: [
        '[class*="model-select" i]',
        'button[aria-label*="model" i]',
      ],
      newChatSelectors: [
        '[class*="new-chat" i]',
        'a[href="/"]',
      ],
      canvasSelectors: [],
    },
    grok: {
      name: 'grok',
      label: 'Grok',
      hosts: ['grok.com', 'www.grok.com'],
      hostSuffixes: ['.grok.com'],
      editorSelectors: [
        'form textarea[aria-label]',
        'form textarea',
        'div.ProseMirror[contenteditable="true"]',
        'textarea[placeholder]',
        '[contenteditable="true"][role="textbox"]',
        'textarea',
        'div[contenteditable="true"]',
      ],
      responseSelectors: [
        '[data-testid="assistant-message"]',
        '.message-bubble[data-author="assistant"]',
        '.response-content-markdown',
        '[class*="assistant" i] .prose',
      ],
      markdownSelectors: ['.response-content-markdown', '.markdown', '.prose'],
      thoughtSelectors: [
        '[data-testid*="think" i]',
        '[class*="thinking-container" i]',
      ],
      modelSwitcherSelectors: [
        '[data-testid="model-selector"]',
        'button[aria-label*="Model" i]',
      ],
      newChatSelectors: [
        'a[href="/"][aria-label*="New" i]',
        'button[aria-label*="New chat" i]',
      ],
      canvasSelectors: [
        '[data-testid*="canvas" i]',
        '[data-testid*="artifact" i]',
      ],
    },
  };

  function currentProvider() {
    const h = (location && location.hostname ? location.hostname : '').toLowerCase();
    for (const adapter of Object.values(PROVIDER_ADAPTERS)) {
      if (adapter.hosts && adapter.hosts.includes(h)) return adapter.name;
      if (adapter.hostSuffixes && adapter.hostSuffixes.some((suf) => h.endsWith(suf))) return adapter.name;
    }
    return 'gemini';
  }

  function currentAdapter() {
    return PROVIDER_ADAPTERS[currentProvider()] || PROVIDER_ADAPTERS.gemini;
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
    const testId = el.getAttribute && (el.getAttribute('data-test-id') || el.getAttribute('data-testid'));
    if (testId) out.testId = testId;
    return out;
  }

  function normText(s) {
    return String(s || '').replace(/\u00a0/g, ' ').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();
  }

  // Extract visible human label of a button without Material icon font ligatures (e.g. "play_arrow", "send").
  function cleanButtonText(btn) {
    if (!btn) return '';
    const parts = [];
    const walk = (n) => {
      if (!n) return;
      if (n.nodeType === 3) {
        parts.push(n.nodeValue || '');
        return;
      }
      if (n.nodeType !== 1) return;
      const tag = n.tagName;
      if (tag === 'MAT-ICON' || tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT') return;
      if (n.getAttribute('aria-hidden') === 'true') return;
      const cls = String(n.className || '');
      if (/\b(google-symbols|material-symbols|material-icons|mat-icon|cdk-visually-hidden|sr-only)\b/i.test(cls)) return;
      for (const c of Array.from(n.childNodes)) walk(c);
    };
    walk(btn);
    return normText(parts.join(' '));
  }

  const MESSAGE_ANCESTOR_SEL = [
    'model-response',
    'user-query',
    'message-content',
    '[data-message-author-role]',
    '[data-testid="assistant-message"]',
    '.font-claude-message',
    '.segment-assistant',
    '.chat-content-item-assistant',
    '.ds-markdown',
  ].join(', ');

  // ---------------------------------------------------------------------------
  // Locale-agnostic selectors (en, zh-CN, zh-TW, ja, ko, es, fr, de)
  // ---------------------------------------------------------------------------
  const EDITOR_HINT_RE = /(prompt|message|ask|type|input|chat|reply|write|输入|輸入|提问|提問|询问|詢問|消息|訊息|聊天|入力|メッセージ|質問|プロンプト|입력|메시지|질문|프롬프트|escribe|mensaje|pregunta|demandez|écrire|saisissez|nachricht|frage|eingeben|schreiben)/i;

  const STOP_LABEL_RE = /(?:^|[^a-z])(stop(?:\s+(?:generating|response|streaming))?|detener(?:\s+(?:generación|respuesta))?|parar|arrêter(?:\s+la\s+(?:génération|réponse))?|stopper|stoppen|generierung\s*stoppen|anhalten)(?:$|[^a-z])|(停止|中断|中斷|终止|終止|取消回答|停止生成|停止回應|生成を停止|回答を停止|중지|생성\s*중지|답변\s*중지|멈춤)/i;

  const SEND_LABEL_RE = /(?:^|[^a-z])(send(?:\s+(?:message|prompt))?|submit|enviar(?:\s+mensaje)?|envoyer(?:\s+le\s+message)?|senden|abschicken)(?:$|[^a-z])|(发送|發送|傳送|提交|送出|送信|メッセージを送信|보내기|전송|제출)/i;

  const NEW_CHAT_LABEL_RE = /^(new\s*chat|new\s*conversation|start\s*new\s*chat|create\s*new\s*chat|新聊天|新建聊天|新对话|新對話|发起新对话|發起新對話|新建对话|新建對話|开始新对话|開始新對話|开启新对话|新しいチャット|新規チャット|新しい会話|새\s*채팅|새\s*대화|새로운\s*채팅|nuevo\s*chat|nueva\s*conversación|nouveau\s*chat|nouvelle\s*conversation|nouvelle\s*discussion|neuer\s*chat|neues\s*gespräch|neue\s*unterhaltung)$/i;

  function editorScore(el) {
    let score = 0;
    const label = [
      el.getAttribute('aria-label') || '',
      el.getAttribute('data-placeholder') || '',
      el.getAttribute('placeholder') || '',
    ].join(' ');
    if (EDITOR_HINT_RE.test(label)) score += 2;
    if (el.id === 'prompt-textarea' || el.id === 'chat-input') score += 4;
    if (el.classList && el.classList.contains('ProseMirror')) score += 2;
    if (el.getAttribute('data-lexical-editor') === 'true') score += 2;
    if (el.closest('rich-textarea')) score += 2;
    if (el.closest('input-area-v2, input-area, .input-area, .input-area-container, form, fieldset')) score += 2;
    if (el.closest('main')) score += 1;
    if (el.classList && el.classList.contains('ql-editor')) score += 1;
    return score;
  }

  function findEditor() {
    const adapter = currentAdapter();
    const selectors = [
      ...(adapter.editorSelectors || []),
      '[contenteditable="true"][role="textbox"]',
      'form textarea',
      'textarea',
      'div[contenteditable="true"]',
    ];
    for (const sel of selectors) {
      let els = [];
      try { els = Array.from(document.querySelectorAll(sel)); } catch (_) { els = []; }
      els = els
        .filter(isVisible)
        .filter((el) => !el.disabled && !el.readOnly)
        .filter((el) => !el.closest(MESSAGE_ANCESTOR_SEL))
        .filter((el) => !el.closest('.side-panel, immersive-panel, canvas-panel, .artifact-panel, nav'));
      if (els.length) {
        els.sort((a, b) => editorScore(b) - editorScore(a));
        return els[0];
      }
    }
    return null;
  }

  function getComposerScope(editor) {
    const ed = editor || findEditor();
    if (!ed) return null;
    return (
      ed.closest('input-area-v2, input-area, .input-area, .input-area-container, form, fieldset, [data-testid="composer"]') ||
      ed.closest('rich-textarea') ||
      (ed.parentElement && ed.parentElement.parentElement) ||
      ed.parentElement
    );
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
    return !!(
      btn.disabled ||
      btn.getAttribute('aria-disabled') === 'true' ||
      btn.hasAttribute('data-disabled') ||
      /\b(disabled|ds-icon-button--disabled)\b/.test(String(btn.className || ''))
    );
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
    const tid = (btn.getAttribute('data-testid') || btn.getAttribute('data-test-id') || '').toLowerCase();
    if (tid === 'stop-button' || tid === 'composer-stop-button') return true;
    const label = labelOf(btn);
    if (STOP_LABEL_RE.test(label)) return true;
    const icon = iconName(btn);
    return icon === 'stop' || icon === 'stop_circle';
  }

  function findStopButtons() {
    const stops = allButtons().filter(isStopButton);
    if (stops.length) return stops;
    // Claude streaming attribute check when stop button has icon-only SVG
    if (currentProvider() === 'claude') {
      const streaming = Array.from(document.querySelectorAll('[data-is-streaming="true"]')).filter(isVisible);
      if (streaming.length) {
        const scope = getComposerScope();
        if (scope) {
          const stopInScope = Array.from(scope.querySelectorAll('button')).filter(isVisible).filter((b) => {
            const rect = b.querySelector('svg rect');
            return Boolean(rect);
          });
          if (stopInScope.length) return stopInScope;
        }
      }
    }
    return [];
  }

  function findSendCandidates() {
    const out = [];
    const scope = getComposerScope();
    for (const btn of allButtons()) {
      if (btn.closest(MESSAGE_ANCESTOR_SEL)) continue;
      if (isStopButton(btn) || isMenuLike(btn)) continue;
      let score = 0;
      const label = labelOf(btn);
      const txt = cleanButtonText(btn);
      if (SEND_LABEL_RE.test(label) || (txt && txt.length <= 16 && SEND_LABEL_RE.test(txt))) score += 3;
      const icon = iconName(btn);
      if (icon === 'send' || icon === 'arrow_upward') score += 3;
      if (/\bsend-button\b/i.test(String(btn.className || ''))) score += 2;
      const tid = (btn.getAttribute('data-test-id') || btn.getAttribute('data-testid') || '').toLowerCase();
      if (tid === 'send-button' || tid === 'composer-send-button') score += 4;
      if (scope && scope.contains(btn)) {
        if (btn.getAttribute('type') === 'submit') score += 3;
        if (score > 0) score += 2;
      }
      if (score > 0) out.push({ btn, score });
    }
    // Structural proximity fallback inside composer (e.g. icon-only SVG send buttons in DeepSeek / Kimi / Grok)
    if (!out.length && scope) {
      const candidates = Array.from(scope.querySelectorAll('button, [role="button"]'))
        .filter(isVisible)
        .filter((b) => !isStopButton(b) && !isMenuLike(b));
      for (const b of candidates) {
        const hasSvg = Boolean(b.querySelector('svg, mat-icon'));
        const txt = cleanButtonText(b);
        if (!hasSvg || txt.length > 6) continue;
        // Skip attachment/microphone/plus buttons
        const lbl = labelOf(b);
        if (/(attach|upload|file|voice|mic|audio|plus|add|tool|model|search|think|附件|上传|语音|麦克风|工具)/i.test(lbl)) continue;
        const rect = b.getBoundingClientRect();
        out.push({ btn: b, score: 1 + (rect.left / 10000) + (rect.top / 10000) });
      }
    }
    out.sort((a, b) => b.score - a.score);
    return out.map((x) => x.btn);
  }

  function findNewChatButtons() {
    const out = [];
    const adapter = currentAdapter();
    const directSels = [
      ...(adapter.newChatSelectors || []),
      '[data-test-id="new-chat-button"]',
      '[data-testid="create-new-chat-button"]',
      'button[aria-label="New chat"]',
      'a[aria-label="New chat"]',
    ];
    for (const sel of directSels) {
      let els = [];
      try { els = Array.from(document.querySelectorAll(sel)); } catch (_) { els = []; }
      for (const el of els) {
        if (isVisible(el) && !out.includes(el)) out.push(el);
      }
    }
    for (const el of document.querySelectorAll('button, [role="button"], a[href]')) {
      if (out.includes(el) || !isVisible(el)) continue;
      const label = [
        el.getAttribute('aria-label') || '',
        el.getAttribute('title') || '',
        el.getAttribute('data-test-id') || '',
        el.getAttribute('data-testid') || '',
        el.getAttribute('mattooltip') || '',
        cleanButtonText(el),
      ].filter(Boolean);
      if (label.some((l) => NEW_CHAT_LABEL_RE.test(l.trim()))) out.push(el);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Permission prompts, Deep Research plan-confirmation cards & Clarification cards
  // Broadened across en, zh-CN, zh-TW, ja, ko, es, fr, de
  // ---------------------------------------------------------------------------
  const PERMISSION_LABELS = {
    always: [
      '始终允许', '总是允许', '一律允许', '始終允許', '總是允許', '一律允許',
      '在此对话中允许', '在此聊天中允许', '本次会话始终允许', '在此對話中允許',
      'always allow', 'allow always', 'always',
      'allow for this chat', 'allow for this conversation', 'allow for this session', 'always allow for this chat',
      '常に許可', '항상 허용',
      'permitir siempre', 'toujours autoriser', 'immer zulassen', 'immer erlauben',
    ],
    allow: [
      '允许', '允许此操作', '同意', '确认', '运行工具', '允許', '允許此操作', '確認', '執行工具',
      'allow', 'approve', 'accept', 'confirm', 'run tool',
      '許可', '承認', '허용', '승인',
      'permitir', 'aprobar', 'autoriser', 'accepter', 'zulassen', 'erlauben',
    ],
    once: [
      '允许一次', '仅此一次', '允許一次', '僅此一次',
      'allow once', 'allow this time', 'run once',
      '今回のみ許可', '1回のみ許可', '한 번만 허용',
      'permitir una vez', 'autoriser une fois', 'einmal zulassen',
    ],
    deny: [
      '不允许', '拒绝', '禁止', '取消', '不允許', '拒絕',
      'decline', "don't allow", 'don’t allow', 'block', 'deny', 'reject', 'cancel',
      '許可しない', '拒否', 'キャンセル', '허용 안 함', '거부', '취소',
      'no permitir', 'rechazar', 'denegar', 'cancelar', 'ne pas autoriser', 'refuser', 'annuler', 'nicht zulassen', 'ablehnen', 'abbrechen',
    ],
  };

  const GENERIC_MODAL_BUTTON_RE = /^(confirm|cancel|确认|確認|取消|キャンセル|취소|cancelar|annuler|abbrechen)$/i;

  const PERMISSION_CONTEXT_RE = /(要允许|要允許|允许\s*(?:Gemini|ChatGPT|Claude)|允許\s*(?:Gemini|ChatGPT|Claude)|权限|權限|permission|allow\s+(?:gemini|chatgpt|claude|assistant)|let\s+(?:gemini|chatgpt|claude)|(?:gemini|chatgpt|claude)\s+use|wants\s+to\s+(?:use|run|call|execute)|run\s+tool|call\s+tool|execute\s+tool|use\s+tool|tool\s+call|tool:|mcp|connector|external\s+tool|action\s+confirmation|edit\s*project|webcodex|work_on_project|edit_project_files|read_project_files|search_project|list_project|run_shell|write_file|edit_file|read_file|list_dir|search_files|run_command|desktop-commander|filesystem|是否允许|是否允許|请求访问|請求存取|调用工具|調用工具|执行工具|執行工具|运行工具|连接器|連接器|外部工具|権限|許可しますか|권한|허용하시겠습니까|permiso|autorisation|berechtigung)/i;

  const DEEP_RESEARCH_START_RE = /^(start\s+research|begin\s+research|run\s+research|confirm\s+plan|approve\s+plan|开始研究|開始研究|启动研究|啟動研究|确认研究方案|確認研究方案|开始深度研究|開始深度研究|リサーチを開始|調査を開始|리サーチ開始|리서치\s*시작|연구\s*시작|iniciar\s+investigación|comenzar\s+investigación|démarrer\s+la\s+recherche|lancer\s+la\s+recherche|recherche\s+starten)$/i;

  const DEEP_RESEARCH_CONTEXT_RE = /(research\s*plan|deep\s*research|edit\s*plan|modify\s*plan|研究方案|研究计划|研究計劃|深度研究|修改方案|编辑方案|編輯方案|修改计划|リサーチ計画|調査計画|計画を編集|리서치\s*계획|연구\s*계획|plan\s+de\s+investigación|plan\s+de\s+recherche|forschungsplan)/i;

  // ---------------------------------------------------------------------------
  // Strict fail-closed Read-Only permission policy (active when task.readOnly === true)
  // ---------------------------------------------------------------------------
  const READ_ONLY_SAFE_TOOLS = new Set([
    'read_files',
    'read_file',
    'read_project_files',
    'list_dir',
    'search_files',
    'search_project_texts',
    'search_file_context',
    'inspect_project_artifact',
    'list_projects',
    'read_session_discussion_summary',
    'read_tool_manifest',
    'get_runtime_status',
    'list_jobs',
    'observe_jobs',
  ]);

  const READ_ONLY_DENY_TOOLS = new Set([
    'edit_project_files',
    'write_file',
    'edit_file',
    'delete_file',
    'run_shell',
    'run_command',
    'run_process',
    'run_script',
    'write_job_input',
    'import_host_files',
    'work_on_project',
    'create_file',
    'remove_file',
    'move_file',
    'rename_file',
    'append_file',
    'patch_file',
    'apply_patch',
    'update_file',
    'modify_file',
    'save_file',
    'upload_file',
    'write_project_files',
    'delete_project_files',
    'create_project',
    'delete_project',
    'mkdir',
    'create_dir',
    'create_directory',
    'delete_dir',
    'delete_directory',
    'rmdir',
    'kill_job',
    'cancel_job',
    'stop_job',
    'terminate_process',
    'git_commit',
    'git_push',
    'git_checkout',
    'git_reset',
    'git_merge',
    'git_rebase',
  ]);

  const READ_ONLY_ALLOW_TOOL_RE = new RegExp(
    '(?:^|[^a-z0-9_])(' + Array.from(READ_ONLY_SAFE_TOOLS).join('|') + ')(?:$|[^a-z0-9_])',
    'i',
  );

  const READ_ONLY_DENY_TOOL_RE = new RegExp(
    '(?:^|[^a-z0-9_])(' + Array.from(READ_ONLY_DENY_TOOLS).join('|') + ')(?:$|[^a-z0-9_])',
    'i',
  );

  const READ_ONLY_DENY_VERB_TOOL_RE = /(?:^|[^a-z0-9_])((?:write|edit|modify|update|delete|remove|create|append|patch|apply|rename|move|save|run|exec|execute|spawn|kill|terminate|import|upload|install|deploy|commit|push|checkout|merge|rebase|reset|revert|drop|alter|truncate|chmod|chown|touch)_[a-z0-9_]+)(?![a-z0-9_]*\.[a-z0-9]{1,8}\b)(?:$|[^a-z0-9_])/i;

  const READ_ONLY_DENY_KEYWORD_RE = /(?:^|[^a-z0-9_])(write|edit|modify|delete|remove|run|execute|shell|terminal|command|create|patch|append|rename|move|mkdir|rmdir|chmod|chown|kill|terminate|upload|import|install|deploy|commit|push|reset|rebase|merge|overwrite|truncate)(?:$|[^a-z0-9_])|(写入|寫入|编辑|編輯|修改|删除|刪除|移除|执行|執行|运行|運行|终端|終端|命令|创建|創建|新建|重命名|移动|移動|覆盖|覆蓋|导入|匯入|安装|安裝|提交|推送)/i;

  function classifyReadOnlyPermissionPrompt(contextText, kind = 'permission') {
    if (kind !== 'permission') {
      return {
        allowed: false,
        code: 'non_permission_card',
        reason: `readOnly 模式不自动确认非只读工具卡片 (${kind})`,
      };
    }
    const txt = normText(contextText || '');
    if (!txt) {
      return {
        allowed: false,
        code: 'empty_context',
        reason: '权限提示缺少可识别的上下文，按 fail-closed 拦截',
      };
    }
    const denyToolMatch = txt.match(READ_ONLY_DENY_TOOL_RE);
    if (denyToolMatch && denyToolMatch[1]) {
      return {
        allowed: false,
        code: 'denied_tool',
        matchedTool: denyToolMatch[1].toLowerCase(),
        reason: `检测到写入/修改/执行或非只读工具: ${denyToolMatch[1]}`,
      };
    }
    const denyVerbToolMatch = txt.match(READ_ONLY_DENY_VERB_TOOL_RE);
    if (denyVerbToolMatch && denyVerbToolMatch[1]) {
      return {
        allowed: false,
        code: 'denied_tool',
        matchedTool: denyVerbToolMatch[1].toLowerCase(),
        reason: `检测到疑似变更/执行工具: ${denyVerbToolMatch[1]}`,
      };
    }
    const denyKwMatch = txt.match(READ_ONLY_DENY_KEYWORD_RE);
    if (denyKwMatch) {
      const kw = denyKwMatch[1] || denyKwMatch[2] || '';
      return {
        allowed: false,
        code: 'denied_keyword',
        matchedKeyword: kw,
        reason: `提示包含高风险变更/执行关键词: ${kw}`,
      };
    }
    const allowMatch = txt.match(READ_ONLY_ALLOW_TOOL_RE);
    if (allowMatch && allowMatch[1]) {
      return {
        allowed: true,
        code: 'allowlisted_tool',
        matchedTool: allowMatch[1].toLowerCase(),
        reason: `匹配严格只读工具白名单: ${allowMatch[1]}`,
      };
    }
    return {
      allowed: false,
      code: 'ambiguous_prompt',
      reason: '未明确匹配只读工具白名单，按 fail-closed 拦截',
    };
  }

  function isReadOnlyActive() {
    return autoAllowState.readOnlyCount > 0;
  }

  function accessibleTextOf(btn) {
    const aria = normText(btn.getAttribute('aria-label') || '');
    const text = cleanButtonText(btn) || normText(btn.innerText || btn.textContent || '');
    return { aria, text };
  }

  function permissionOptionOf(btn) {
    const { aria, text } = accessibleTextOf(btn);
    const texts = [text.toLowerCase(), aria.toLowerCase()].filter(Boolean);
    for (const option of Object.keys(PERMISSION_LABELS)) {
      for (const label of PERMISSION_LABELS[option]) {
        const l = label.toLowerCase();
        if (texts.some((t) => t === l)) return option;
      }
    }
    for (const t of texts) {
      if (t.length > 80) continue;
      if (/^(always\s+allow\b|allow\s+always\b|allow\s+for\s+this\s+(?:chat|conversation|session)\b|始终允许|总是允许|始終允許|總是允許)/i.test(t)) {
        return 'always';
      }
      if (/^(allow\s+once\b|allow\s+this\s+time\b|run\s+once\b|允许一次|仅此一次|允許一次|僅此一次)/i.test(t)) {
        return 'once';
      }
      if (/^(don['’]t\s+allow\b|do\s+not\s+allow\b|不允许|不允許)/i.test(t)) {
        return 'deny';
      }
      if (/^(allow\s+@?[a-z0-9_.-]+|允许\s*@?[a-z0-9_.-]+|允許\s*@?[a-z0-9_.-]+)$/i.test(t)) {
        return 'allow';
      }
    }
    return null;
  }

  function hasOnlyGenericModalPair(root) {
    const matchedLabels = [];
    for (const b of Array.from(root.querySelectorAll('button, [role="button"]'))) {
      if (!isVisible(b)) continue;
      const o = permissionOptionOf(b);
      if (!o) continue;
      const { aria, text } = accessibleTextOf(b);
      matchedLabels.push(text || aria);
    }
    return matchedLabels.length > 0 && matchedLabels.some((lbl) => GENERIC_MODAL_BUTTON_RE.test(lbl));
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

  function permissionContextText(btn) {
    let bar = null;
    let best = null;
    let ctx = btn.parentElement;
    for (let depth = 0; depth < 16 && ctx && ctx !== document.documentElement; depth++, ctx = ctx.parentElement) {
      if (optionKindsWithin(ctx).size < 2) continue;
      if (!bar && !hasOnlyGenericModalPair(ctx)) bar = ctx;
      const txt = normText(ctx.innerText || '');
      if (txt.length >= 12 && txt.length <= 3000 && PERMISSION_CONTEXT_RE.test(txt)) {
        best = ctx;
        break;
      }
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
    const enforceReadOnly = Boolean((payload && payload.readOnly === true) || isReadOnlyActive());
    if (enforceReadOnly && option !== 'deny') {
      if (option === 'always') {
        const readOnlyDecision = {
          allowed: false,
          code: 'always_allow_blocked',
          reason: 'readOnly 模式拒绝授予永久权限 (always)',
        };
        recordAutoAllow({
          kind: 'permission',
          option,
          label: target.label,
          contextText: target.contextText,
          source: (payload && payload._source) || 'command',
          clicked: false,
          skipped: true,
          blockedByReadOnly: true,
          readOnlyDecision,
          reason: 'readOnly 模式已拦截授权: ' + readOnlyDecision.reason,
        });
        throw new BridgeError('READ_ONLY_BLOCKED', 'readOnly 模式已拦截永久授权 (always)', { readOnlyDecision, permissionPrompt: prompt });
      }
      const readOnlyDecision = classifyReadOnlyPermissionPrompt(target.contextText, 'permission');
      if (!readOnlyDecision.allowed) {
        recordAutoAllow({
          kind: 'permission',
          option,
          label: target.label,
          contextText: target.contextText,
          source: (payload && payload._source) || 'command',
          clicked: false,
          skipped: true,
          blockedByReadOnly: true,
          readOnlyDecision,
          reason: 'readOnly 模式已拦截授权: ' + readOnlyDecision.reason,
        });
        throw new BridgeError('READ_ONLY_BLOCKED', 'readOnly 模式已拦截权限请求: ' + readOnlyDecision.reason, { readOnlyDecision, permissionPrompt: prompt });
      }
    }
    const before = { kind: 'permission', option, label: target.label, contextText: target.contextText, url: location.href, title: document.title, clickedAt: new Date().toISOString() };
    try { target.btn.click(); } catch (e) { throw new BridgeError('CLICK_FAILED', '点击权限按钮失败: ' + String((e && e.message) || e)); }
    let dismissed = false;
    const started = now();
    while (now() - started < 5000) {
      await sleep(200);
      const stillActionable = collectPermissionControls().some((c) => c.btn === target.btn && c.contextText === target.contextText && !isDisabled(c.btn));
      if (!stillActionable) { dismissed = true; break; }
    }
    return { clicked: true, ...before, dismissed };
  }

  function collectPermissionGroups() {
    const controls = collectPermissionControls();
    const groups = new Map();
    for (const c of controls) {
      if (!groups.has(c.contextText)) groups.set(c.contextText, []);
      groups.get(c.contextText).push(c);
    }
    return groups;
  }

  function findPendingAutoAllowControl() {
    const groups = collectPermissionGroups();
    const readOnlyMode = isReadOnlyActive();
    const targets = [];
    for (const list of groups.values()) {
      const kinds = new Set(list.map((c) => c.option));
      if (kinds.size < 2) continue;
      const pending = list.filter((c) => !isDisabled(c.btn));
      if (!pending.length) continue;
      if (readOnlyMode) {
        const decision = classifyReadOnlyPermissionPrompt(pending[0].contextText, 'permission');
        if (!decision.allowed) return null;
        // Least privilege in readOnly mode: prefer 'once' -> 'allow', never auto-click 'always'.
        let target = pending.filter((c) => c.option === 'once');
        if (!target.length) target = pending.filter((c) => c.option === 'allow');
        if (target.length !== 1) return null;
        targets.push({ ...target[0], kind: 'permission', readOnlyDecision: decision });
      } else {
        let target = pending.filter((c) => c.option === 'always');
        if (!target.length) target = pending.filter((c) => c.option === 'allow');
        if (!target.length) target = pending.filter((c) => c.option === 'once');
        if (target.length > 1) return null;
        if (target.length === 1) targets.push({ ...target[0], kind: 'permission' });
      }
    }
    if (targets.length !== 1) return null;
    return targets[0];
  }

  function findPendingReadOnlyBlockedPrompt(scopeResponses) {
    if (!isReadOnlyActive()) return null;
    const groups = collectPermissionGroups();
    for (const list of groups.values()) {
      const kinds = new Set(list.map((c) => c.option));
      if (kinds.size < 2) continue;
      const pending = list.filter((c) => !isDisabled(c.btn));
      if (!pending.length) continue;
      const sample = pending[0];
      const decision = classifyReadOnlyPermissionPrompt(sample.contextText, 'permission');
      const allowBtn = pending.find((c) => c.option === 'once')
        || pending.find((c) => c.option === 'allow')
        || pending.find((c) => c.option === 'always');
      const allowBtns = pending.filter((c) => c.option !== 'deny').map((c) => c.btn);
      if (!decision.allowed) {
        return {
          kind: 'permission',
          btn: allowBtn ? allowBtn.btn : sample.btn,
          btns: allowBtns.length ? allowBtns : [sample.btn],
          option: allowBtn ? allowBtn.option : sample.option,
          label: allowBtn ? allowBtn.label : sample.label,
          contextText: sample.contextText,
          options: pending.map((c) => c.label).filter(Boolean),
          readOnlyDecision: decision,
        };
      }
      const hasLeastPriv = pending.some((c) => c.option === 'once' || c.option === 'allow');
      if (!hasLeastPriv && pending.some((c) => c.option === 'always')) {
        return {
          kind: 'permission',
          btn: allowBtn ? allowBtn.btn : sample.btn,
          btns: allowBtns.length ? allowBtns : [sample.btn],
          option: 'always',
          label: allowBtn ? allowBtn.label : sample.label,
          contextText: sample.contextText,
          options: pending.map((c) => c.label).filter(Boolean),
          readOnlyDecision: {
            allowed: false,
            code: 'only_always_allow_available',
            matchedTool: decision.matchedTool,
            reason: 'readOnly 模式拒绝点击永久授权 (always)，仅允许单次/临时只读授权',
          },
        };
      }
    }
    const plan = findDeepResearchPlanCard(scopeResponses);
    if (plan) {
      return {
        kind: 'deep_research_plan',
        btn: plan.btn,
        btns: [plan.btn],
        option: 'allow',
        label: plan.label,
        contextText: plan.contextText,
        options: plan.options,
        readOnlyDecision: classifyReadOnlyPermissionPrompt(plan.contextText, 'deep_research_plan'),
      };
    }
    return null;
  }

  // Detect Gemini Deep Research plan-confirmation card ("Start research" / "开始研究" / "Begin research").
  function findDeepResearchPlanCard(scopeResponses) {
    const composer = getComposerScope();
    const candidates = [];
    for (const btn of allButtons()) {
      if (isDisabled(btn)) continue;
      if (composer && composer.contains(btn)) continue;
      if (btn.closest('nav, side-nav, side-nav-v2, header, [role="navigation"], [role="menu"]')) continue;
      if (Array.isArray(scopeResponses) && scopeResponses.length > 0) {
        const inFresh = scopeResponses.some((r) => r.contains(btn));
        const inPlanEl = Boolean(btn.closest('deep-research-plan, research-plan, [class*="research-plan" i], [data-test-id*="research" i]'));
        if (!inFresh && !inPlanEl) continue;
      }
      const { aria, text } = accessibleTextOf(btn);
      const matched = (text && DEEP_RESEARCH_START_RE.test(text))
        ? text
        : ((aria && DEEP_RESEARCH_START_RE.test(aria)) ? aria : '');
      if (!matched) continue;

      let cardEl = btn.closest('deep-research-plan, research-plan, [class*="research-plan" i], [data-test-id*="research" i], mat-card, .card');
      if (!cardEl) {
        let cur = btn.parentElement;
        for (let d = 0; d < 10 && cur && cur !== document.body; d++, cur = cur.parentElement) {
          const t = normText(cur.innerText || '');
          if (t.length >= 20 && t.length <= 5000 && (DEEP_RESEARCH_CONTEXT_RE.test(t) || cur.tagName === 'MODEL-RESPONSE')) {
            cardEl = cur;
            break;
          }
        }
      }
      const contextText = cardEl ? normText(cardEl.innerText || '').slice(0, 900) : matched;
      const siblingOptions = cardEl
        ? Array.from(cardEl.querySelectorAll('button, [role="button"]'))
            .filter(isVisible)
            .filter((b) => !isDisabled(b))
            .map((b) => cleanButtonText(b) || normText(b.getAttribute('aria-label') || ''))
            .filter((s) => s && s.length <= 60)
            .slice(0, 6)
        : [matched];

      candidates.push({
        kind: 'deep_research_plan',
        btn,
        label: matched,
        contextText,
        options: Array.from(new Set(siblingOptions.length ? siblingOptions : [matched])),
      });
    }
    if (!candidates.length) return null;
    return candidates[candidates.length - 1];
  }

  async function clickDeepResearchPlanCard(planCard) {
    if (!planCard || !planCard.btn || !planCard.btn.isConnected || isDisabled(planCard.btn)) {
      throw new BridgeError('PLAN_BUTTON_NOT_FOUND', '研究方案确认按钮已不可用');
    }
    const before = {
      kind: 'deep_research_plan',
      label: planCard.label,
      contextText: planCard.contextText,
      url: location.href,
      title: document.title,
      clickedAt: new Date().toISOString(),
    };
    try {
      planCard.btn.click();
    } catch (e) {
      throw new BridgeError('CLICK_FAILED', '点击研究方案确认按钮失败: ' + String((e && e.message) || e));
    }
    let dismissed = false;
    const started = now();
    while (now() - started < 5000) {
      await sleep(200);
      if (!planCard.btn.isConnected || !isVisible(planCard.btn) || isDisabled(planCard.btn)) {
        dismissed = true;
        break;
      }
    }
    return { clicked: true, ...before, dismissed };
  }

  function hasActiveDeepResearchIndicator(scopeResponses) {
    const sel = [
      'deep-research-progress',
      'research-progress',
      '[data-test-id*="research-progress" i]',
      '[class*="deep-research-running" i]',
      '[class*="research-progress" i]',
    ].join(', ');
    try {
      const els = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      if (els.length > 0) return true;
    } catch (_) { /* ignore */ }
    if (Array.isArray(scopeResponses) && scopeResponses.length > 0) {
      const latest = scopeResponses[scopeResponses.length - 1];
      try {
        const bars = Array.from(latest.querySelectorAll('[role="progressbar"], mat-progress-bar, mat-progress-spinner')).filter(isVisible);
        if (bars.length > 0) return true;
      } catch (_) { /* ignore */ }
    }
    return false;
  }

  function hasActiveToolCallIndicator(scopeResponses) {
    if (!Array.isArray(scopeResponses) || !scopeResponses.length) return false;
    const latest = scopeResponses[scopeResponses.length - 1];
    const sel = [
      'tool-call-step[data-running="true"]',
      '[data-test-id*="tool-running" i]',
      '[data-testid*="tool-running" i]',
      '[class*="tool-calling" i]',
      '[data-testid*="mcp-running" i]',
      '[class*="mcp-tool-running" i]',
      'code-execution-progress',
    ].join(', ');
    try {
      return Array.from(latest.querySelectorAll(sel)).some(isVisible);
    } catch (_) {
      return false;
    }
  }

  // Detect pending approval card (when autoAllow === false) or structured clarification questionnaire card.
  function detectPendingApprovalCard(scopeResponses) {
    const perm = inspectPermissionPrompt();
    if (perm && perm.pending) {
      const options = perm.buttons.filter((b) => !b.disabled).map((b) => b.label).filter(Boolean);
      const prompt = perm.contexts[0] || 'Tool permission approval required';
      return {
        summary: '页面等待工具权限确认: ' + prompt.slice(0, 180),
        card: {
          kind: 'approval',
          subkind: 'permission',
          prompt,
          options,
        },
      };
    }
    const plan = findDeepResearchPlanCard(scopeResponses);
    if (plan) {
      return {
        summary: '页面等待 Deep Research 研究方案确认: ' + plan.label,
        card: {
          kind: 'approval',
          subkind: 'deep_research_plan',
          prompt: plan.contextText,
          options: plan.options,
        },
      };
    }
    return null;
  }

  function detectClarificationCard(scopeResponses) {
    if (!Array.isArray(scopeResponses) || !scopeResponses.length) return null;
    const latest = scopeResponses[scopeResponses.length - 1];
    if (!latest || !isVisible(latest)) return null;

    const cardSelectors = [
      '[data-test-id*="clarification" i]',
      '[data-testid*="clarification" i]',
      '[class*="clarification-card" i]',
      '[class*="questionnaire" i]',
      'clarification-card',
      'follow-up-questions',
      'form',
    ];
    let containers = [];
    for (const sel of cardSelectors) {
      try {
        const found = Array.from(latest.querySelectorAll(sel)).filter(isVisible);
        for (const el of found) if (!containers.includes(el)) containers.push(el);
      } catch (_) { /* ignore */ }
    }

    for (const card of containers) {
      const choiceEls = Array.from(card.querySelectorAll(
        'input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"], mat-radio-button, mat-checkbox, [data-testid*="option" i], [data-test-id*="option" i]',
      )).filter((el) => isVisible(el) || (el.parentElement && isVisible(el.parentElement)));

      const buttons = Array.from(card.querySelectorAll('button, [role="button"]'))
        .filter(isVisible)
        .filter((b) => !isDisabled(b));
      const submitBtn = buttons.find((b) => /^(submit|continue|confirm|next|send|提交|继续|繼續|确认|確認|送信|次へ|제출|계속)$/i.test(cleanButtonText(b) || normText(b.getAttribute('aria-label') || '')));

      if (choiceEls.length < 2 && !(card.tagName !== 'FORM' && buttons.length >= 2 && /clarification|questionnaire/i.test(card.className || ''))) {
        continue;
      }
      if (card.tagName === 'FORM' && !submitBtn && choiceEls.length < 2) continue;

      const options = [];
      for (const ch of choiceEls) {
        const lbl = ch.closest('label') || ch;
        const txt = normText(lbl.innerText || lbl.textContent || ch.getAttribute('aria-label') || '');
        if (txt && txt.length <= 160 && !options.includes(txt)) options.push(txt);
      }
      if (!options.length) {
        for (const b of buttons) {
          if (b === submitBtn) continue;
          const txt = cleanButtonText(b);
          if (txt && txt.length <= 120 && !options.includes(txt)) options.push(txt);
        }
      }
      if (options.length < 2) continue;

      const prompt = normText(card.innerText || '').slice(0, 900);
      return {
        summary: '页面需要用户选择澄清问题选项: ' + prompt.slice(0, 180),
        card: {
          kind: 'clarification',
          prompt,
          options: options.slice(0, 16),
        },
      };
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Persistent auto-allow watcher (handles tool permission prompts & Deep Research plan cards)
  // ---------------------------------------------------------------------------
  const autoAllowState = {
    started: false,
    tried: new WeakSet(),
    blockedRecorded: new WeakSet(),
    timer: null,
    scheduledBtn: null,
    scheduledKind: '',
    scheduledAt: 0,
    delayMs: 0,
    clicking: false,
    lastClickedAt: 0,
    lastClickedKind: '',
    suppressCount: 0,
    readOnlyCount: 0,
    seq: 0,
    history: [],
    lastScanAt: 0,
    scanTimer: null,
  };

  function recordReadOnlyBlockedPrompt(blocked, source = 'watcher') {
    if (!blocked) return null;
    const targetBtns = (Array.isArray(blocked.btns) && blocked.btns.length
      ? blocked.btns
      : (blocked.btn ? [blocked.btn] : [])).filter(Boolean);
    if (!targetBtns.length) return null;
    const alreadyRecorded = targetBtns.some((b) => autoAllowState.blockedRecorded.has(b));
    for (const b of targetBtns) {
      autoAllowState.blockedRecorded.add(b);
      autoAllowState.tried.add(b);
    }
    if (alreadyRecorded) return null;
    const decision = blocked.readOnlyDecision || {
      allowed: false,
      code: 'ambiguous_prompt',
      reason: '未明确匹配只读工具白名单，按 fail-closed 拦截',
    };
    const entry = recordAutoAllow({
      kind: blocked.kind || 'permission',
      option: blocked.option,
      label: blocked.label,
      contextText: blocked.contextText,
      source,
      clicked: false,
      skipped: true,
      blockedByReadOnly: true,
      readOnlyDecision: decision,
      reason: 'readOnly 模式已拦截自动允许: ' + decision.reason,
    });
    try {
      console.warn('[GeminiBridge] blocked auto-allow in readOnly mode', JSON.stringify({
        kind: entry.kind,
        label: entry.label,
        code: decision.code,
        matchedTool: decision.matchedTool,
        matchedKeyword: decision.matchedKeyword,
        reason: decision.reason,
      }));
    } catch (_) { /* ignore */ }
    return entry;
  }

  function autoAllowEventsSince(t) {
    return autoAllowState.history.filter((e) => e.atMs >= t);
  }

  function recordAutoAllow(entry) {
    const e = { seq: ++autoAllowState.seq, atMs: now(), at: new Date().toISOString(), ...entry };
    autoAllowState.history.push(e);
    if (autoAllowState.history.length > 100) autoAllowState.history.splice(0, autoAllowState.history.length - 100);
    return e;
  }

  function findNextAutoActionTarget() {
    if (isReadOnlyActive()) {
      const blocked = findPendingReadOnlyBlockedPrompt();
      if (blocked) {
        recordReadOnlyBlockedPrompt(blocked, 'watcher');
        return null;
      }
      const perm = findPendingAutoAllowControl();
      if (perm && !autoAllowState.tried.has(perm.btn)) return perm;
      return null;
    }
    const perm = findPendingAutoAllowControl();
    if (perm && !autoAllowState.tried.has(perm.btn)) return perm;
    const plan = findDeepResearchPlanCard();
    if (plan && !autoAllowState.tried.has(plan.btn)) return plan;
    return null;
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

  async function runScheduledAutoAllow(btn, kind, delayMs) {
    if (autoAllowState.suppressCount > 0) return;
    if (!btn.isConnected || isDisabled(btn)) {
      recordAutoAllow({ kind, delayMs, source: 'watcher', skipped: true, reason: '按钮在等待期间已消失或禁用，未点击' });
      return;
    }
    autoAllowState.clicking = true;
    try {
      if (kind === 'deep_research_plan') {
        if (isReadOnlyActive()) {
          const curPlan = findDeepResearchPlanCard();
          if (curPlan && curPlan.btn === btn) {
            recordReadOnlyBlockedPrompt({
              kind: 'deep_research_plan',
              btn,
              option: 'allow',
              label: curPlan.label,
              contextText: curPlan.contextText,
              readOnlyDecision: classifyReadOnlyPermissionPrompt(curPlan.contextText, 'deep_research_plan'),
            }, 'watcher');
          }
          return;
        }
        const curPlan = findDeepResearchPlanCard();
        if (!curPlan || curPlan.btn !== btn) {
          recordAutoAllow({ kind, delayMs, source: 'watcher', skipped: true, reason: '等待期间研究方案卡片已变化，未点击' });
          return;
        }
        const res = await clickDeepResearchPlanCard(curPlan);
        autoAllowState.lastClickedAt = now();
        autoAllowState.lastClickedKind = 'deep_research_plan';
        recordAutoAllow({ delayMs, source: 'watcher', ...res });
        try { console.log('[GeminiBridge] auto-confirmed Deep Research plan', JSON.stringify({ delayMs, label: res.label, dismissed: res.dismissed })); } catch (_) { /* ignore */ }
      } else {
        const cur = findPendingAutoAllowControl();
        if (!cur || cur.btn !== btn) {
          if (isReadOnlyActive()) {
            const blocked = findPendingReadOnlyBlockedPrompt();
            if (blocked) {
              recordReadOnlyBlockedPrompt(blocked, 'watcher');
              return;
            }
          }
          recordAutoAllow({ kind, delayMs, source: 'watcher', skipped: true, reason: '等待期间权限卡已变化，未点击' });
          return;
        }
        if (isReadOnlyActive()) {
          const recheck = classifyReadOnlyPermissionPrompt(cur.contextText, 'permission');
          if (!recheck.allowed || cur.option === 'always') {
            const group = collectPermissionGroups().get(cur.contextText) || [];
            const siblingBtns = group
              .filter((c) => !isDisabled(c.btn) && c.option !== 'deny')
              .map((c) => c.btn);
            recordReadOnlyBlockedPrompt({
              kind: 'permission',
              btn: cur.btn,
              btns: siblingBtns.length ? siblingBtns : [cur.btn],
              option: cur.option,
              label: cur.label,
              contextText: cur.contextText,
              readOnlyDecision: recheck.allowed
                ? { allowed: false, code: 'always_allow_blocked', matchedTool: recheck.matchedTool, reason: 'readOnly 模式拒绝点击永久授权 (always)' }
                : recheck,
            }, 'watcher');
            return;
          }
        }
        const res = await clickPermission({ option: cur.option, confirm: true, readOnly: isReadOnlyActive(), _source: 'watcher' });
        autoAllowState.lastClickedAt = now();
        autoAllowState.lastClickedKind = 'permission';
        recordAutoAllow({ delayMs, source: 'watcher', ...res });
        try { console.log('[GeminiBridge] auto-allowed permission prompt', JSON.stringify({ delayMs, label: res.label, dismissed: res.dismissed })); } catch (_) { /* ignore */ }
      }
    } catch (e) {
      recordAutoAllow({ kind, delayMs, source: 'watcher', error: String((e && e.message) || e), code: e && e.code });
    } finally {
      autoAllowState.clicking = false;
      autoAllowState.scheduledBtn = null;
      autoAllowState.scheduledKind = '';
      requestAutoAllowScan();
    }
  }

  function autoAllowWatchScan() {
    autoAllowState.lastScanAt = now();
    if (!autoAllowState.started || autoAllowState.suppressCount > 0) return;
    if (autoAllowState.timer || autoAllowState.clicking) return;
    const pending = findNextAutoActionTarget();
    if (!pending || autoAllowState.tried.has(pending.btn)) return;
    const btn = pending.btn;
    const kind = pending.kind || 'permission';
    const delayMs = randInt(1000, 2000);
    autoAllowState.scheduledBtn = btn;
    autoAllowState.scheduledKind = kind;
    autoAllowState.scheduledAt = now();
    autoAllowState.delayMs = delayMs;
    autoAllowState.timer = setTimeout(() => {
      autoAllowState.timer = null;
      if (autoAllowState.suppressCount > 0) {
        autoAllowState.scheduledBtn = null;
        autoAllowState.scheduledKind = '';
        return;
      }
      autoAllowState.tried.add(btn);
      runScheduledAutoAllow(btn, kind, delayMs);
    }, delayMs);
  }

  function startAutoAllowWatcher() {
    if (autoAllowState.started) return;
    autoAllowState.started = true;
    try {
      const mo = new MutationObserver(() => requestAutoAllowScan());
      mo.observe(document.documentElement || document, { childList: true, subtree: true });
    } catch (_) { /* ignore */ }
    setTimeout(() => autoAllowWatchScan(), 350);
    setInterval(() => { if (autoAllowState.suppressCount === 0) autoAllowWatchScan(); }, 2500);
    requestAutoAllowScan();
  }

  // ---------------------------------------------------------------------------
  //Quota / Rate-Limit / Auth Expiry / CAPTCHA Classification & /probe Health
  // ---------------------------------------------------------------------------
  const CAPTCHA_URL_OR_TITLE_RE = /(\/cdn-cgi\/challenge|google\.com\/sorry|verify\s+you\s+are\s+human|just\s+a\s+moment\.\.\.|attention\s+required!\s*\|\s*cloudflare|人机验证|人機驗證)/i;
  const AUTH_URL_RE = /(\/(?:login|signin|sign-in|auth\/login)(?:\/|\?|$)|accounts\.google\.com\/v3\/signin|accounts\.google\.com\/servicelogin|auth\.openai\.com)/i;
  const LOGIN_CTA_RE = /^(sign\s*in|log\s*in|sign\s*in\s*to\s*continue|log\s*in\s*to\s*continue|登录|登入|ログイン|로그인|iniciar\s*sesión|se\s*connecter|anmelden)$/i;
  const AUTH_EXPIRED_BANNER_RE = /(session\s+expired|please\s+(?:log|sign)\s+in|sign\s+in\s+to\s+continue|you\s+need\s+to\s+(?:log|sign)\s+in|登录已过期|请先登录|請先登入|会话已过期|會話已過期|ログインしてください|セッションの有効期限|로그인해\s*주세요|세션이\s*만료|inicia\s+sesión\s+para\s+continuar|veuillez\s+vous\s+connecter|bitte\s+melden\s+sie\s+sich\s+an)/i;

  const MODEL_CAP_RE = /(reached\s+your\s+[a-z0-9.+-]+\s+limit|hit\s+the\s+(?:plus|pro|team|free)\s+plan\s+limit\s+for|reached\s+your\s+limit\s+for\s+gemini|responses\s+will\s+use\s+another\s+model\s+until|model\s+usage\s+cap|已达到该模型的使用上限|已達到此模型的用量上限|该模型今日额度已用完|モデルの利用上限に達しました|모델\s*사용\s*한도에\s*도달|límite\s+de\s+uso\s+del\s+modelo|limite\s+de\s+ce\s+modèle|modelllimit\s+erreicht)/i;

  const RATE_LIMIT_RE = /(too\s+many\s+requests|you(?:'|’)ve\s+reached\s+(?:the|your)\s+(?:current\s+)?(?:usage|message|daily)\s+(?:cap|limit)|usage\s+limit\s+reached|rate\s+limit\s+exceeded|exceeded\s+your\s+quota|out\s+of\s+free\s+messages|请求过于频繁|請求過於頻繁|已达到使用上限|已達到使用上限|提问次数已达上限|對話次數已達上限|服务器繁忙，请稍后再试|リクエストが多すぎます|利用上限に達しました|요청이\s*너무\s*많습니다|사용\s*한도에\s*도달|demasiadas\s+solicitudes|límite\s+de\s+mensajes|trop\s+de\s+requêtes|limite\s+d'utilisation|zu\s+viele\s+anfragen|nutzungslimit\s+erreicht)/i;

  function collectVisibleAlertElements() {
    const sel = [
      '[role="alert"]',
      '[role="alertdialog"]',
      'mat-snack-bar-container',
      '.mat-mdc-snack-bar-container',
      '[data-testid*="toast" i]',
      '[data-testid*="rate-limit" i]',
      '[data-testid*="limit-banner" i]',
      '[class*="rate-limit" i]',
      '[class*="quota-banner" i]',
      '.error-banner',
    ].join(', ');
    let els = [];
    try { els = Array.from(document.querySelectorAll(sel)); } catch (_) { els = []; }
    return els
      .filter(isVisible)
      .filter((el) => !el.closest(MESSAGE_ANCESTOR_SEL));
  }

  function collectVisibleAlertTexts() {
    const out = new Set();
    for (const el of collectVisibleAlertElements()) {
      const t = normText(el.innerText || el.textContent || '');
      if (t) out.add(t.slice(0, 400));
    }
    return out;
  }

  function hasVisibleCaptchaChallenge() {
    const href = String(location && location.href ? location.href : '');
    const title = String(document && document.title ? document.title : '');
    if (CAPTCHA_URL_OR_TITLE_RE.test(href) || CAPTCHA_URL_OR_TITLE_RE.test(title)) {
      return 'Challenge page detected (' + (title || href).slice(0, 120) + ')';
    }
    const sel = [
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="turnstile"]',
      'iframe[src*="recaptcha/api2/bframe"]',
      'iframe[src*="hcaptcha.com"]',
      '#challenge-running',
      '#challenge-form',
      '#cf-turnstile',
    ].join(', ');
    try {
      const found = Array.from(document.querySelectorAll(sel))
        .filter(isVisible)
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width >= 40 && r.height >= 24;
        });
      if (found.length > 0) {
        return 'Visible CAPTCHA / anti-bot challenge widget detected';
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  function classifyPageBlockingIssue({ baselineAlerts = null, requireFreshAlert = false } = {}) {
    // 1) CAPTCHA check (never click or solve; immediately report)
    const captchaReason = hasVisibleCaptchaChallenge();
    if (captchaReason) {
      return {
        code: 'CAPTCHA_REQUIRED',
        healthStatus: 'captcha',
        message: '页面出现人机验证 (CAPTCHA)，请在浏览器标签页中手动完成后重试: ' + captchaReason,
        data: { provider: currentProvider(), url: location.href, reason: captchaReason },
      };
    }

    // 2) Login / Auth expiry check
    const href = String(location && location.href ? location.href : '');
    const editor = findEditor();
    if (AUTH_URL_RE.test(href)) {
      return {
        code: 'AUTH_REQUIRED',
        healthStatus: 'logged_out',
        message: currentAdapter().label + ' 当前处于未登录或登录跳转页，请先在浏览器中完成登录',
        data: { provider: currentProvider(), url: href },
      };
    }
    if (!editor) {
      const loginBtns = Array.from(document.querySelectorAll('a[href], button, [role="button"]'))
        .filter(isVisible)
        .filter((el) => {
          const h = (el.getAttribute('href') || '').toLowerCase();
          if (h.includes('servicelogin') || h.includes('/auth/login') || h.includes('/login')) return true;
          const tid = (el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '').toLowerCase();
          if (tid === 'login-button' || tid === 'welcome-login-button') return true;
          const txt = cleanButtonText(el) || normText(el.getAttribute('aria-label') || '');
          return LOGIN_CTA_RE.test(txt);
        });
      if (loginBtns.length > 0) {
        return {
          code: 'AUTH_REQUIRED',
          healthStatus: 'logged_out',
          message: currentAdapter().label + ' 会话未登录或已退出，请在浏览器标签页中登录账号',
          data: { provider: currentProvider(), url: href },
        };
      }
    }

    // 3) UI banners / toasts / composer notices outside chat messages
    const alertTexts = [];
    for (const el of collectVisibleAlertElements()) {
      const t = normText(el.innerText || el.textContent || '').slice(0, 400);
      if (!t) continue;
      if (requireFreshAlert && baselineAlerts && baselineAlerts.has(t)) continue;
      alertTexts.push(t);
    }
    const composer = getComposerScope(editor);
    if (composer) {
      const composerText = normText(composer.innerText || '').slice(0, 500);
      if (composerText && (!requireFreshAlert || !baselineAlerts || !baselineAlerts.has(composerText))) {
        if (MODEL_CAP_RE.test(composerText) || RATE_LIMIT_RE.test(composerText) || AUTH_EXPIRED_BANNER_RE.test(composerText)) {
          alertTexts.push(composerText);
        }
      }
    }

    for (const txt of alertTexts) {
      if (AUTH_EXPIRED_BANNER_RE.test(txt)) {
        return {
          code: 'AUTH_REQUIRED',
          healthStatus: 'logged_out',
          message: currentAdapter().label + ' 登录会话已过期: ' + txt.slice(0, 200),
          data: { provider: currentProvider(), url: href, banner: txt.slice(0, 240) },
        };
      }
      if (MODEL_CAP_RE.test(txt)) {
        return {
          code: 'MODEL_CAP_REACHED',
          healthStatus: 'rate_limited',
          message: currentAdapter().label + ' 当前模型额度已达上限: ' + txt.slice(0, 200),
          data: { provider: currentProvider(), url: href, banner: txt.slice(0, 240) },
        };
      }
      if (RATE_LIMIT_RE.test(txt)) {
        return {
          code: 'RATE_LIMITED',
          healthStatus: 'rate_limited',
          message: currentAdapter().label + ' 触发速率或配额限制: ' + txt.slice(0, 200),
          data: { provider: currentProvider(), url: href, banner: txt.slice(0, 240) },
        };
      }
    }

    return null;
  }

  function computeProbeHealth(editor, activeModel) {
    const issue = classifyPageBlockingIssue();
    if (issue) {
      return {
        status: issue.healthStatus,
        code: issue.code,
        summary: issue.message,
      };
    }
    if (!editor) {
      return {
        status: 'selector_broken',
        summary: '未在 ' + currentAdapter().label + ' 页面定位到输入框（页面可能尚未加载完成或前端 DOM 已改版）',
      };
    }
    return {
      status: 'ok',
      summary: 'Ready (' + currentProvider() + (activeModel ? ' · ' + activeModel : '') + ')',
    };
  }

  // ---------------------------------------------------------------------------
  // Response Containers, Thought Extraction & High-Fidelity HTML-to-Markdown
  // ---------------------------------------------------------------------------
  function getResponseElements() {
    const adapter = currentAdapter();
    for (const sel of adapter.responseSelectors || []) {
      let els = [];
      try { els = Array.from(document.querySelectorAll(sel)); } catch (_) { els = []; }
      if (sel === 'model-response') {
        els = els.filter((el) => !el.parentElement || !el.parentElement.closest('model-response'));
      }
      if (sel === '.ds-markdown') {
        els = els.filter((el) => !el.closest('.ds-think-content, [class*="think-content" i]'));
      }
      els = els.filter((el) => !el.closest('.side-panel, immersive-panel, canvas-panel, .artifact-panel, [role="dialog"], nav, header'));
      els = els.filter((el) => !els.some((other) => other !== el && other.contains(el)));
      const visible = els.filter(isVisible);
      if (visible.length) return visible;
    }
    return [];
  }

  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'PRE', 'BLOCKQUOTE', 'TABLE', 'TR', 'SECTION', 'ARTICLE', 'HEADER',
    'FOOTER', 'HR', 'DL', 'DT', 'DD', 'FIGURE', 'FIGCAPTION', 'CODE-BLOCK',
  ]);
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'BUTTON', 'MAT-ICON',
    'SVG', 'AUDIO', 'VIDEO', 'CANVAS', 'FORM',
  ]);

  const THOUGHT_SUMMARY_HINT_RE = /(thought|thinking|reason|思考|推理|已思考|已深度思考|思考过程|思考過程|思考プロセス|사고\s*과정|razonamiento|réflexion|gedanken)/i;

  const CODE_TOOLBAR_NOISE_RE = /^(copy\s*code|copy|copied!?|edit|run|download|wrap|output|use\s+code\s+with\s+caution\.?|复制代码|複製程式碼|已复制|已複製|复制|複製|编辑|編輯|运行|執行|下载|下載|谨慎使用代码|請謹慎使用程式碼|コードをコピー|コピー|복사|코드\s*복사|copiar\s*código|copier\s*le\s*code|code\s*kopieren)$/i;

  const KNOWN_LANG_MAP = {
    'c++': 'cpp',
    'c#': 'csharp',
    'f#': 'fsharp',
    'objective-c': 'objc',
    'shell': 'bash',
    'sh': 'sh',
    'zsh': 'bash',
    'console': 'bash',
    'terminal': 'bash',
    'js': 'javascript',
    'ts': 'typescript',
    'py': 'python',
    'rb': 'ruby',
    'rs': 'rust',
    'yml': 'yaml',
    'md': 'markdown',
    'plaintext': '',
    'plain text': '',
    'text': 'text',
  };

  const EXT_LANG_MAP = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
    ts: 'typescript', tsx: 'tsx', py: 'python', rb: 'ruby', rs: 'rust',
    go: 'go', java: 'java', kt: 'kotlin', swift: 'swift', cpp: 'cpp',
    cc: 'cpp', cxx: 'cpp', c: 'c', h: 'c', hpp: 'cpp', cs: 'csharp',
    php: 'php', sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell',
    json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', xml: 'xml',
    html: 'html', htm: 'html', css: 'css', scss: 'scss', sql: 'sql',
    md: 'markdown', diff: 'diff', patch: 'diff', dockerfile: 'dockerfile',
  };

  function isThoughtElement(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = node.tagName;
    if (tag === 'MODEL-THOUGHTS') return true;
    const cls = typeof node.className === 'string' ? node.className : '';
    if (/\b(thoughts|thought-container|thinking-block|ds-think-content|thinking-box)\b/i.test(cls)) return true;
    if (/k1-think|thinking-content|thought-process/i.test(cls)) return true;
    const tid = (node.getAttribute('data-testid') || node.getAttribute('data-test-id') || '');
    if (/thought|thinking|reasoning/i.test(tid)) return true;
    if (tag === 'DETAILS') {
      const summary = node.querySelector('summary');
      const sumText = summary ? normText(summary.innerText || summary.textContent || '') : '';
      if (THOUGHT_SUMMARY_HINT_RE.test(sumText) || !node.closest('.markdown')) {
        return true;
      }
    }
    return false;
  }

  function isInsideThought(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (isThoughtElement(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isToolbarChromeElement(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = node.tagName;
    if (tag === 'MESSAGE-ACTIONS' || tag === 'RESPONSE-ACTIONS' || tag === 'SOURCE-FOOTNOTE') return false;
    if (node.getAttribute('role') === 'toolbar') return true;
    const cls = typeof node.className === 'string' ? node.className : '';
    if (/\b(code-block-decoration|code-block-header|code-block-toolbar|code-block-title|code-block-lang|code-block-internal-footer|code-header|copy-code|response-footer|message-footer|cdk-visually-hidden|mat-mdc-button-touch-target|sr-only)\b/i.test(cls)) {
      return true;
    }
    if (!/^H[1-6]$/.test(tag) && /\bheader-formatted\b/i.test(cls)) {
      return true;
    }
    const tid = (node.getAttribute('data-testid') || node.getAttribute('data-test-id') || '');
    if (/^(copy-code|code-header|code-block-header|message-actions|turn-actions)/i.test(tid)) return true;
    return false;
  }

  function extractThoughtSummary(responseEl) {
    const adapter = currentAdapter();
    const roots = responseEl ? [responseEl] : getResponseElements().slice(-1);
    if (!roots.length) return '';
    const root = roots[0];
    const sels = [
      ...(adapter.thoughtSelectors || []),
      'model-thoughts',
      '.thoughts',
      '.thought-container',
      '.ds-think-content',
      '.thinking-box',
      '[data-testid*="thought" i]',
      '[data-testid*="thinking" i]',
      'details',
    ];
    const texts = [];
    const seen = new Set();
    for (const sel of sels) {
      let els = [];
      try { els = Array.from(root.querySelectorAll(sel)); } catch (_) { els = []; }
      for (const el of els) {
        if (seen.has(el) || !isThoughtElement(el)) continue;
        seen.add(el);
        const t = normText(el.textContent || '');
        if (t) texts.push(t);
      }
    }
    if (!texts.length) return '';
    const joined = texts.join('\n');
    return joined.length > 1000 ? joined.slice(-1000) : joined;
  }

  function normalizeLangToken(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (Object.prototype.hasOwnProperty.call(KNOWN_LANG_MAP, s)) return KNOWN_LANG_MAP[s];
    if (/^[a-z0-9_+#.-]{1,20}$/.test(s) && !/^(hljs|code|pre|block|line|wrap|copy|dark|light|font|text-.*)$/.test(s)) {
      return s;
    }
    return '';
  }

  function inferLangFromFilename(name) {
    const base = String(name || '').trim().split(/[\\/]/).pop() || '';
    if (!base) return '';
    const lower = base.toLowerCase();
    if (lower === 'dockerfile') return 'dockerfile';
    const dot = lower.lastIndexOf('.');
    if (dot > 0 && dot < lower.length - 1) {
      const ext = lower.slice(dot + 1);
      if (EXT_LANG_MAP[ext]) return EXT_LANG_MAP[ext];
    }
    return '';
  }

  function findCodeBlockWrapper(el) {
    if (!el) return null;
    if (typeof el.closest === 'function') {
      const direct = el.closest('code-block, .code-block, .md-code-block');
      if (direct && !/^(BODY|HTML|MAIN)$/i.test(direct.tagName || '') && !(direct.classList && direct.classList.contains('markdown'))) {
        return direct;
      }
    }
    let cur = el.parentElement;
    for (let d = 0; d < 4 && cur && cur.nodeType === 1; d++, cur = cur.parentElement) {
      if (cur.tagName === 'CODE-BLOCK' || (cur.classList && (cur.classList.contains('code-block') || cur.classList.contains('md-code-block')))) {
        return cur;
      }
      if (cur.classList && cur.classList.contains('markdown')) break;
      if (/^(BODY|HTML|MAIN|MODEL-RESPONSE|MESSAGE-CONTENT)$/i.test(cur.tagName || '')) break;
    }
    return el.parentElement || null;
  }

  function inferCodeMeta(wrapperEl, preEl, codeEl) {
    let lang = '';
    let title = '';
    const candidates = [codeEl, preEl, wrapperEl].filter(Boolean);

    for (const el of candidates) {
      const dataLang = el.getAttribute && (el.getAttribute('data-language') || el.getAttribute('data-lang') || el.getAttribute('language'));
      if (dataLang && !lang) lang = normalizeLangToken(dataLang);
      const cls = typeof el.className === 'string' ? el.className : '';
      const m = cls.match(/(?:^|\s)(?:language-|lang-)([a-z0-9_+#.-]+)/i);
      if (m && m[1] && !lang) lang = normalizeLangToken(m[1]);
    }

    // Inspect header elements inside wrapperEl or preEl (before codeEl)
    const headerScope = wrapperEl || preEl;
    if (headerScope) {
      const headerSels = [
        '.code-block-decoration',
        '.code-block-header',
        '.code-header',
        '[class*="code-header" i]',
        '[class*="code-block-header" i]',
        '[class*="header-formatted" i]',
        'div.flex.items-center.justify-between',
      ];
      let headerEl = null;
      for (const hs of headerSels) {
        try {
          const found = headerScope.querySelector(hs);
          const containsCode = codeEl && typeof found?.contains === 'function' && found.contains(codeEl);
          const containsPre = preEl && preEl !== wrapperEl && typeof found?.contains === 'function' && found.contains(preEl);
          if (found && !containsCode && !containsPre && (!codeEl || typeof codeEl.contains !== 'function' || !codeEl.contains(found))) {
            headerEl = found;
            break;
          }
        } catch (_) { /* ignore */ }
      }
      if (!headerEl && wrapperEl && (wrapperEl.tagName === 'CODE-BLOCK' || (wrapperEl.classList && wrapperEl.classList.contains('code-block')))) {
        const innerChildren = Array.from(wrapperEl.children || []);
        for (const ch of innerChildren) {
          if (ch === preEl || ch === codeEl) break;
          if (codeEl && typeof ch.contains === 'function' && ch.contains(codeEl)) break;
          if (preEl && preEl !== wrapperEl && typeof ch.contains === 'function' && ch.contains(preEl)) break;
          const childTokens = Array.from(ch.querySelectorAll ? ch.querySelectorAll('span, div, strong, code') : [])
            .filter((el) => !el.querySelector('span, div, button') && !(typeof el.closest === 'function' && el.closest('button')))
            .map((el) => normText(el.textContent || ''))
            .filter((t) => t && t.length <= 64 && !CODE_TOOLBAR_NOISE_RE.test(t));
          if (!childTokens.length) {
            const rawHeader = cleanButtonText(ch);
            if (rawHeader && rawHeader.length <= 64 && !CODE_TOOLBAR_NOISE_RE.test(rawHeader)) {
              childTokens.push(rawHeader);
            }
          }
          if (childTokens.some((tok) => Boolean(normalizeLangToken(tok) || inferLangFromFilename(tok)))) {
            headerEl = ch;
            break;
          }
        }
      }
      if (headerEl) {
        const tokens = Array.from(headerEl.querySelectorAll('span, div, strong, code'))
          .filter((el) => !el.querySelector('span, div, button') && !el.closest('button'))
          .map((el) => normText(el.textContent || ''))
          .filter((t) => t && t.length <= 64 && !CODE_TOOLBAR_NOISE_RE.test(t));
        if (!tokens.length) {
          const rawHeader = cleanButtonText(headerEl);
          if (rawHeader && rawHeader.length <= 64 && !CODE_TOOLBAR_NOISE_RE.test(rawHeader)) {
            tokens.push(rawHeader);
          }
        }
        for (const tok of tokens) {
          if (/[./]/.test(tok) && /\.[a-z0-9]{1,8}$/i.test(tok)) {
            if (!title) title = tok;
            if (!lang) lang = inferLangFromFilename(tok);
          } else if (!lang) {
            const nl = normalizeLangToken(tok);
            if (nl) lang = nl;
          }
        }
      }
    }

    return { lang, title };
  }

  // Extract raw text inside <code> or <pre> while preserving 100% of leading indentation and horizontal spaces!
  function extractRawCodeText(codeRoot, preFallbackRoot) {
    const target = codeRoot || preFallbackRoot;
    if (!target) return '';
    const chunks = [];
    const LINE_BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'TR']);

    const walkCode = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const val = String(node.nodeValue || '')
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n')
          .replace(/\u00a0/g, ' ')
          .replace(/\u200b/g, '');
        chunks.push(val);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) return;
      if (isToolbarChromeElement(node)) return;
      // When walking <pre> directly without a <code> child, skip any header toolbar div that holds buttons
      if (!codeRoot && node !== target && tag === 'DIV' && node.querySelector('button') && !node.querySelector('pre, code')) {
        const stripped = cleanButtonText(node);
        if (!stripped || stripped.length <= 32) return;
      }
      if (tag === 'BR') {
        chunks.push('\n');
        return;
      }
      const isLineBlock = node !== target && (
        LINE_BLOCK_TAGS.has(tag) ||
        (node.classList && (node.classList.contains('cm-line') || node.classList.contains('view-line') || node.classList.contains('code-line')))
      );
      if (isLineBlock && chunks.length > 0) {
        const prev = chunks[chunks.length - 1];
        if (prev && !prev.endsWith('\n')) chunks.push('\n');
      }
      for (const c of Array.from(node.childNodes)) walkCode(c);
      if (isLineBlock && chunks.length > 0) {
        const prev = chunks[chunks.length - 1];
        if (prev && !prev.endsWith('\n')) chunks.push('\n');
      }
    };

    walkCode(target);
    // Strip ONLY outer blank newlines (never .trim(), which would eat leading spaces on line 1!).
    return chunks.join('').replace(/^\n+/, '').replace(/\n+$/, '');
  }

  function makeCodeFence(code) {
    let maxRun = 2;
    const matches = String(code || '').match(/`+/g);
    if (matches) {
      for (const m of matches) if (m.length > maxRun) maxRun = m.length;
    }
    return '`'.repeat(Math.max(3, maxRun + 1));
  }

  function makeInlineCodeSpan(code) {
    const clean = String(code || '').replace(/\r?\n/g, ' ').replace(/\u00a0/g, ' ').replace(/\u200b/g, '');
    if (!clean) return '';
    let maxRun = 0;
    const matches = clean.match(/`+/g);
    if (matches) {
      for (const m of matches) if (m.length > maxRun) maxRun = m.length;
    }
    const ticks = '`'.repeat(maxRun + 1);
    const needsPad = clean.startsWith('`') || clean.endsWith('`') || (clean.startsWith(' ') && clean.endsWith(' ') && clean.trim().length > 0);
    return needsPad ? `${ticks} ${clean} ${ticks}` : `${ticks}${clean}${ticks}`;
  }

  function resolveHttpUrl(rawHref) {
    if (typeof rawHref !== 'string') return '';
    const trimmed = rawHref.trim();
    if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed) || /^mailto:/i.test(trimmed)) return '';
    try {
      const u = new URL(trimmed, location.href);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
    } catch (_) { /* ignore */ }
    return '';
  }

  function escapeMdLinkLabel(s) {
    return String(s || '').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
  }

  function isLikelyGeneratedOrContentImage(img) {
    if (!img || img.tagName !== 'IMG') return false;
    const src = String(img.currentSrc || img.getAttribute('src') || '').trim();
    if (!src || /^javascript:/i.test(src)) return false;
    if (/google\.com\/s2\/favicons|favicon|\.ico(?:\?|$)|avatar|profile[-_]?pic/i.test(src)) return false;
    if (img.closest('a[data-testid*="citation" i], source-footnote, .citation, button')) return false;
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if ((w > 0 && w < 48) || (h > 0 && h < 48)) return false;
    return /^(https?:|data:image\/|blob:)/i.test(src);
  }

  function normalizeBlock(s, protectedState = null) {
    const rawLines = String(s || '')
      .replace(/\r/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\u200b/g, '')
      .split('\n');

    const cleanedLines = [];
    for (const rawLine of rawLines) {
      let indent = '';
      let rest = rawLine;
      const indMatch = rest.match(/^\x00GB_INDENT_(\d+)\x00/);
      if (indMatch) {
        indent = ' '.repeat(Number(indMatch[1]) || 0);
        rest = rest.slice(indMatch[0].length);
      }
      const line = rest.replace(/[ \t]+/g, ' ').trim();
      if (!line) {
        if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] !== '') {
          cleanedLines.push('');
        }
      } else {
        cleanedLines.push(indent + line);
      }
    }

    // Merge orphan list marker lines ("- " or "1.") with the following content line
    // while keeping intentional paragraph breaks intact.
    const merged = [];
    for (let i = 0; i < cleanedLines.length; i++) {
      const cur = cleanedLines[i];
      if (/^(\s*(?:\d+\.|[-*]))$/.test(cur)) {
        let nextIdx = i + 1;
        while (nextIdx < cleanedLines.length && cleanedLines[nextIdx] === '') nextIdx++;
        if (nextIdx < cleanedLines.length && !/^\x00GB_BLOCK_\d+\x00$/.test(cleanedLines[nextIdx])) {
          merged.push(cur + ' ' + cleanedLines[nextIdx].trim());
          i = nextIdx;
          continue;
        }
      }
      merged.push(cur);
    }

    let text = merged.join('\n').replace(/\n{3,}/g, '\n\n').trim();

    if (protectedState) {
      for (let i = 0; i < protectedState.inlines.length; i++) {
        text = text.split(`\x00GB_INLINE_${i}\x00`).join(protectedState.inlines[i]);
      }
      for (let i = 0; i < protectedState.blocks.length; i++) {
        text = text.split(`\x00GB_BLOCK_${i}\x00`).join(protectedState.blocks[i]);
      }
      text = text.replace(/\n{3,}/g, '\n\n').trim();
    }
    return text;
  }

  function convertDomToBundle(root) {
    const protectedState = { blocks: [], inlines: [] };
    const citations = [];
    const citationUrls = new Set();
    const artifacts = [];
    const images = [];
    const imageSrcs = new Set();

    const addBlockPlaceholder = (mdBlock) => {
      const idx = protectedState.blocks.length;
      protectedState.blocks.push(mdBlock);
      return `\n\n\x00GB_BLOCK_${idx}\x00\n\n`;
    };

    const addInlinePlaceholder = (mdInline) => {
      const idx = protectedState.inlines.length;
      protectedState.inlines.push(mdInline);
      return `\x00GB_INLINE_${idx}\x00`;
    };

    const recordCitation = (title, url) => {
      if (!url || citationUrls.has(url)) return;
      citationUrls.add(url);
      citations.push({ title: title || url, url });
    };

    const recordImage = (img) => {
      if (!isLikelyGeneratedOrContentImage(img)) return;
      const src = String(img.currentSrc || img.src || img.getAttribute('src') || '').trim();
      if (!src || imageSrcs.has(src)) return;
      imageSrcs.add(src);
      const alt = normText(img.getAttribute('alt') || img.getAttribute('aria-label') || 'Generated image');
      images.push({ alt, src });
    };

    const renderInlineFragment = (containerNode, ctx) => {
      const buf = [];
      for (const child of Array.from(containerNode.childNodes)) {
        walk(child, buf, { ...ctx, inlineOnly: true });
      }
      let s = buf.join('').replace(/\r?\n/g, ' ').replace(/[ \t]+/g, ' ').trim();
      for (let i = 0; i < protectedState.inlines.length; i++) {
        s = s.split(`\x00GB_INLINE_${i}\x00`).join(protectedState.inlines[i]);
      }
      return s;
    };

    const renderTableMarkdown = (tableEl, ctx) => {
      const trs = Array.from(tableEl.querySelectorAll('tr')).filter((tr) => tr.closest('table') === tableEl);
      if (!trs.length) return '';
      const rows = [];
      for (const tr of trs) {
        const cells = Array.from(tr.children).filter((c) => c.tagName === 'TH' || c.tagName === 'TD');
        if (!cells.length) continue;
        const row = cells.map((cell) => renderInlineFragment(cell, ctx).replace(/\|/g, '\\|'));
        rows.push(row);
      }
      if (!rows.length) return '';
      const colCount = rows.reduce((m, r) => Math.max(m, r.length), 0);
      if (colCount === 0) return '';
      const padRow = (r) => {
        const copy = r.slice();
        while (copy.length < colCount) copy.push('');
        return '| ' + copy.join(' | ') + ' |';
      };
      const lines = [
        padRow(rows[0]),
        '| ' + Array(colCount).fill('---').join(' | ') + ' |',
      ];
      for (let i = 1; i < rows.length; i++) lines.push(padRow(rows[i]));
      return addBlockPlaceholder(lines.join('\n'));
    };

    const renderCodeBlock = (wrapperEl, preEl, codeEl) => {
      const { lang, title } = inferCodeMeta(wrapperEl, preEl, codeEl);
      const rawCode = extractRawCodeText(codeEl, preEl);
      const fence = makeCodeFence(rawCode);
      const fenced = `${fence}${lang}\n${rawCode}\n${fence}`;
      if (rawCode.length > 0) {
        artifacts.push({
          title: title || (lang ? `${lang} snippet #${artifacts.length + 1}` : `snippet #${artifacts.length + 1}`),
          lang: lang || '',
          content: rawCode,
        });
      }
      return addBlockPlaceholder(fenced);
    };

    const walk = (node, out, ctx) => {
      if (!node) return;
      if (node.nodeType === 3) {
        out.push(node.nodeValue || '');
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) return;
      if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return;
      if (isThoughtElement(node) || isToolbarChromeElement(node)) return;

      if (tag === 'IMG') {
        recordImage(node);
        return;
      }
      if (tag === 'BR') {
        out.push('\n');
        return;
      }
      if (tag === 'HR') {
        out.push('\n\n---\n\n');
        return;
      }

      // 1) Code-block custom element or Gemini .code-block card (even without <pre>)
      const isCodeBlockWrapper = !ctx.inlineOnly && (
        tag === 'CODE-BLOCK' ||
        (tag === 'DIV' && node.classList && (
          node.classList.contains('formatted-code-block-internal-container') ||
          (node.classList.contains('code-block') && Boolean(node.querySelector('pre, code, [data-test-id="code-content"], [data-testid="code-content"], .code-container, .formatted-code-block-internal-container')))
        ))
      );
      if (isCodeBlockWrapper) {
        const wrapper = (node.classList && node.classList.contains('formatted-code-block-internal-container'))
          ? (findCodeBlockWrapper(node) || node)
          : node;
        const pre = node.querySelector('pre') || node.querySelector('.formatted-code-block-internal-container') || node;
        const code = (pre && pre.querySelector && pre.querySelector('code, [data-test-id="code-content"], [data-testid="code-content"], .code-container'))
          || node.querySelector('code, [data-test-id="code-content"], [data-testid="code-content"], .code-container')
          || null;
        out.push(renderCodeBlock(wrapper, pre, code));
        return;
      }

      // 2) <pre> block (never collapse whitespace or trim leading indentation!)
      if (tag === 'PRE') {
        const code = node.querySelector('code, [data-test-id="code-content"], [data-testid="code-content"], .code-container');
        out.push(renderCodeBlock(findCodeBlockWrapper(node), node, code));
        return;
      }

      // 3) Standalone block-level code-content element (Gemini variant without <pre>) or inline <code>
      if (tag === 'CODE') {
        const isBlockCodeEl = !ctx.inlineOnly && (
          node.getAttribute('data-test-id') === 'code-content' ||
          node.getAttribute('data-testid') === 'code-content' ||
          (node.classList && node.classList.contains('code-container'))
        );
        if (isBlockCodeEl) {
          out.push(renderCodeBlock(findCodeBlockWrapper(node), node, node));
          return;
        }
        const span = makeInlineCodeSpan(node.textContent || '');
        if (span) out.push(addInlinePlaceholder(span));
        return;
      }

      // 4) Markdown pipe <table>
      if (tag === 'TABLE' && !ctx.inlineOnly) {
        const tbl = renderTableMarkdown(node, ctx);
        if (tbl) {
          out.push(tbl);
          return;
        }
      }

      // 5) Headings H1..H6
      if (/^H[1-6]$/.test(tag) && !ctx.inlineOnly) {
        const level = Number(tag.slice(1));
        const headingText = renderInlineFragment(node, { ...ctx, inHeading: true });
        if (headingText) {
          out.push(`\n\n${'#'.repeat(level)} ${headingText}\n\n`);
        }
        return;
      }

      // 6) Links <a href="https://...">label</a>
      if (tag === 'A') {
        const resolved = resolveHttpUrl(node.getAttribute('href') || '');
        let label = renderInlineFragment(node, ctx);
        if (!label) {
          label = normText(node.getAttribute('aria-label') || node.getAttribute('title') || '');
        }
        if (resolved) {
          let fallbackTitle = label;
          if (!fallbackTitle) {
            try { fallbackTitle = new URL(resolved).hostname; } catch (_) { fallbackTitle = resolved; }
          }
          recordCitation(fallbackTitle, resolved);
          out.push(addInlinePlaceholder(`[${escapeMdLinkLabel(fallbackTitle)}](${resolved})`));
        } else if (label) {
          out.push(label);
        }
        return;
      }

      // 7) Blockquote
      if (tag === 'BLOCKQUOTE' && !ctx.inlineOnly) {
        const innerBuf = [];
        for (const c of Array.from(node.childNodes)) walk(c, innerBuf, ctx);
        const innerNorm = normalizeBlock(innerBuf.join(''), null);
        if (innerNorm) {
          const quoted = innerNorm.split('\n').map((l) => (l ? '> ' + l : '>')).join('\n');
          out.push('\n\n' + quoted + '\n\n');
        }
        return;
      }

      // 8) Lists (UL / OL / LI)
      if (tag === 'UL' || tag === 'OL') {
        out.push('\n');
        const nextCtx = { ...ctx, listDepth: (ctx.listDepth || 0) + 1 };
        for (const c of Array.from(node.childNodes)) walk(c, out, nextCtx);
        out.push('\n');
        return;
      }

      if (tag === 'LI') {
        const depth = Math.max(0, (ctx.listDepth || 1) - 1);
        const indentToken = depth > 0 ? `\x00GB_INDENT_${depth * 2}\x00` : '';
        const pt = node.parentElement ? node.parentElement.tagName : 'UL';
        let marker = '- ';
        if (pt === 'OL') {
          const startAttr = Number(node.parentElement.getAttribute('start') || 1) || 1;
          const idx = Array.from(node.parentElement.children).filter((c) => c.tagName === 'LI').indexOf(node);
          marker = (idx >= 0 ? startAttr + idx : 1) + '. ';
        }
        const liBuf = [];
        for (const c of Array.from(node.childNodes)) walk(c, liBuf, ctx);
        const liInner = liBuf.join('').replace(/^\n+/, '').replace(/\n+$/, '');
        out.push('\n' + indentToken + marker + liInner);
        return;
      }

      // 9) Strong / Emphasis inline formatting
      if ((tag === 'STRONG' || tag === 'B') && !ctx.inHeading && !ctx.inStrong) {
        const inner = [];
        for (const c of Array.from(node.childNodes)) walk(c, inner, { ...ctx, inStrong: true });
        const joined = inner.join('');
        if (joined.trim() && !joined.includes('\n')) {
          const lead = /^\s/.test(joined) ? ' ' : '';
          const trail = /\s$/.test(joined) ? ' ' : '';
          out.push(`${lead}**${joined.trim()}**${trail}`);
          return;
        }
        out.push(joined);
        return;
      }

      const block = !ctx.inlineOnly && BLOCK_TAGS.has(tag);
      if (block) out.push('\n');
      for (const c of Array.from(node.childNodes)) walk(c, out, ctx);
      if (block) out.push('\n');
    };

    const out = [];
    walk(root, out, { listDepth: 0, inlineOnly: false, inHeading: false, inStrong: false });
    const text = normalizeBlock(out.join(''), protectedState);
    return { text, citations, artifacts, images };
  }

  function domText(root) {
    return convertDomToBundle(root).text;
  }

  function extractSupplementalCitationsAndImages(responseEl, bundle) {
    if (!responseEl) return;
    const citationUrls = new Set(bundle.citations.map((c) => c.url));
    const imageSrcs = new Set(bundle.images.map((i) => i.src));

    // Grounding / footnote links outside `.markdown` (e.g. Gemini sources carousel, ChatGPT citations drawer)
    let links = [];
    try { links = Array.from(responseEl.querySelectorAll('a[href]')); } catch (_) { links = []; }
    for (const a of links) {
      if (isInsideThought(a)) continue;
      const url = resolveHttpUrl(a.getAttribute('href') || '');
      if (!url || citationUrls.has(url)) continue;
      citationUrls.add(url);
      let title = normText(a.innerText || a.textContent || a.getAttribute('aria-label') || a.getAttribute('title') || '');
      if (!title) {
        try { title = new URL(url).hostname; } catch (_) { title = url; }
      }
      bundle.citations.push({ title: title.slice(0, 160), url });
    }

    // Generated images inside `responseEl` outside `.markdown` (e.g. `generated-image` custom elements)
    let imgs = [];
    try { imgs = Array.from(responseEl.querySelectorAll('img')); } catch (_) { imgs = []; }
    for (const img of imgs) {
      if (isInsideThought(img) || !isLikelyGeneratedOrContentImage(img)) continue;
      const src = String(img.currentSrc || img.src || img.getAttribute('src') || '').trim();
      if (!src || imageSrcs.has(src)) continue;
      imageSrcs.add(src);
      const alt = normText(img.getAttribute('alt') || img.getAttribute('aria-label') || 'Generated image');
      bundle.images.push({ alt, src });
    }
  }

  // Extract open Gemini `.side-panel` Canvas code/docs (or ChatGPT Canvas / Claude Artifact side panel)
  function extractCanvasArtifacts(existingArtifacts = []) {
    const adapter = currentAdapter();
    const sels = [
      ...(adapter.canvasSelectors || []),
      '.side-panel',
      'immersive-panel',
      'canvas-panel',
      '[data-test-id*="immersive" i]',
      '[data-testid*="canvas" i]',
      '[data-testid*="artifact" i]',
      '.artifact-panel',
    ];
    const panels = [];
    for (const sel of sels) {
      let found = [];
      try { found = Array.from(document.querySelectorAll(sel)); } catch (_) { found = []; }
      for (const p of found) {
        if (!isVisible(p)) continue;
        if (p.closest('nav, side-nav, side-nav-v2, [role="navigation"]')) continue;
        if (!panels.some((o) => o === p || o.contains(p) || p.contains(o))) {
          panels.push(p);
        }
      }
    }
    if (!panels.length) return existingArtifacts;

    const seenKeys = new Set(existingArtifacts.map((a) => `${a.lang}::${a.content}`));
    const out = existingArtifacts.slice();

    for (const panel of panels) {
      let title = 'Canvas Artifact';
      try {
        const headerEl = panel.querySelector(
          '.immersive-editor-header, .panel-header, [class*="artifact-header" i], [class*="canvas-header" i], header, h1, h2, [class*="title" i]',
        );
        const ht = headerEl ? cleanButtonText(headerEl) : '';
        if (ht && ht.length <= 120) title = ht;
      } catch (_) { /* ignore */ }

      let content = '';
      let lang = inferLangFromFilename(title);

      // 1) CodeMirror 6 (.cm-content > .cm-line)
      const cmContent = panel.querySelector('.cm-editor .cm-content, .cm-content');
      if (cmContent && isVisible(cmContent)) {
        const cmLines = Array.from(cmContent.querySelectorAll('.cm-line'));
        if (cmLines.length) {
          content = cmLines.map((l) => String(l.textContent || '').replace(/\u00a0/g, ' ').replace(/\u200b/g, '')).join('\n');
        } else {
          content = extractRawCodeText(cmContent, null);
        }
        if (!lang) {
          const dl = cmContent.getAttribute('data-language');
          if (dl) lang = normalizeLangToken(dl);
        }
      }

      // 2) Monaco editor (.monaco-editor .view-lines .view-line)
      if (!content) {
        const viewLines = Array.from(panel.querySelectorAll('.monaco-editor .view-lines .view-line'));
        if (viewLines.length) {
          const sorted = viewLines.slice().sort((a, b) => (parseFloat(a.style.top) || 0) - (parseFloat(b.style.top) || 0));
          content = sorted.map((l) => String(l.textContent || '').replace(/\u00a0/g, ' ').replace(/\u200b/g, '')).join('\n');
        }
      }

      // 3) <pre> / <code> inside panel
      if (!content) {
        const pre = panel.querySelector('pre');
        if (pre && isVisible(pre)) {
          const code = pre.querySelector('code');
          const meta = inferCodeMeta(panel, pre, code);
          if (!lang && meta.lang) lang = meta.lang;
          content = extractRawCodeText(code, pre);
        }
      }

      // 4) Document Canvas (.ProseMirror / [contenteditable] / .markdown inside side-panel)
      if (!content) {
        const docEl = panel.querySelector('.ProseMirror, [contenteditable="true"], .markdown, .prose');
        if (docEl && isVisible(docEl)) {
          content = domText(docEl);
          if (!lang && content) lang = 'markdown';
        }
      }

      content = String(content || '').replace(/^\n+/, '').replace(/\n+$/, '');
      if (content) {
        const key = `${lang}::${content}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          out.push({ title, lang: lang || '', content });
        }
      }
    }
    return out;
  }

  function extractResponseBundle(el) {
    if (!el) return { text: '', citations: [], artifacts: extractCanvasArtifacts([]), images: [] };
    const adapter = currentAdapter();
    let bestBundle = null;
    try {
      const mdSel = (adapter.markdownSelectors || ['.markdown']).join(', ');
      const md = Array.from(el.querySelectorAll(mdSel)).filter((m) => !isInsideThought(m));
      const tops = md.filter((m) => !md.some((o) => o !== m && o.contains(m)));
      for (let i = tops.length - 1; i >= 0; i--) {
        const b = convertDomToBundle(tops[i]);
        if (b.text) {
          bestBundle = b;
          break;
        }
      }
    } catch (_) { /* fall through */ }

    if (!bestBundle) {
      bestBundle = convertDomToBundle(el);
    }
    if (!bestBundle.text) {
      bestBundle.text = normalizeBlock(el.textContent || '');
    }
    extractSupplementalCitationsAndImages(el, bestBundle);
    bestBundle.artifacts = extractCanvasArtifacts(bestBundle.artifacts);
    return bestBundle;
  }

  function extractResponseText(el) {
    return extractResponseBundle(el).text;
  }

  function isEditorEmpty(el) {
    if (!el) return true;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      return normText(el.value || '') === '';
    }
    return normText(el.innerText || el.textContent || '') === '';
  }

  // Buttons in the prompt-box area (used by diagnostics only).
  function inputAreaButtons(max) {
    const scope = getComposerScope();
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
    const sel = '[class*="stop" i], [aria-label*="stop" i], [aria-label*="停止"], [data-test-id*="stop" i], [data-testid*="stop" i], [id*="stop" i]';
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
    const mdAll = Array.from(el.querySelectorAll('.markdown, .ds-markdown, .markdown-body, .prose'));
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
  // Diagnostics (/probe + health scoring)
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
      const area = getComposerScope(editor);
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
    const activeModel = getActiveModelName();
    const health = computeProbeHealth(editor, activeModel);
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      health,
      provider: currentProvider(),
      supportedProviders: Object.keys(PROVIDER_ADAPTERS),
      activeModel,
      editor: editor ? { ...describe(editor), textPreview: ((editor.value != null ? editor.value : editor.innerText) || '').slice(0, 80) } : null,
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
        scheduledKind: autoAllowState.scheduledKind || undefined,
        scheduledAt: autoAllowState.scheduledAt || undefined,
        delayMs: autoAllowState.delayMs || undefined,
        clicking: autoAllowState.clicking,
        suppressCount: autoAllowState.suppressCount,
        readOnlyCount: autoAllowState.readOnlyCount,
        readOnlyActive: isReadOnlyActive(),
        lastClickedAt: autoAllowState.lastClickedAt || undefined,
        recent: autoAllowState.history.slice(-10),
      },
      errors,
      fileInputCount: document.querySelectorAll('input[type="file"]').length,
    };
  }

  // ---------------------------------------------------------------------------
  // Model / Mode & Thinking Level selector (6 Providers + Proximity Fallbacks)
  // ---------------------------------------------------------------------------
  const MODEL_SWITCHER_LABEL_RE = /(模式选择器|模式選擇器|切换模型|切換模型|模型选择器|模型選擇器|mode\s*picker|model\s*selector|switch\s*model|モード選択|モデル選択|모델\s*선택|selector\s*de\s*modelo|sélecteur\s*de\s*modèle|modellauswahl)/i;

  const KNOWN_MODEL_BADGE_RE = /\b(gemini|flash|pro|neon|carbon|hydrogen|thinking|fast|gpt-?[0-9o]|o1|o3|o4|claude|sonnet|opus|haiku|deepseek|r1|v3|kimi|k1\.5|k2|grok)\b|(快速|思考|专业|專業|推理)/i;

  const MODEL_ALIAS_GROUPS = [
    ['fast', 'flash', '快速', '高速', '빠름', 'rápido', 'rapide', 'schnell'],
    ['thinking', 'think', 'reasoning', '思考', '推理', '사고', 'razonamiento', 'réflexion', 'denken'],
    ['pro', '专业', '專業'],
    ['neon'],
    ['carbon'],
    ['hydrogen'],
    ['sonnet'],
    ['opus'],
    ['haiku'],
    ['r1', 'deepthink', '深度思考'],
  ];

  const THINKING_LEVEL_ALIAS_GROUPS = [
    ['off', 'none', 'disable', 'disabled', '关闭', '關閉', '无', '無', '不思考', 'オフ', '끄기', 'desactivado', 'désactivé', 'aus'],
    ['minimal', 'min', 'lowest', '最低', '极低', '極低', '最小', '최소'],
    ['low', 'light', '低', '轻度', '輕度', '较快', '較快', '낮음', 'bajo', 'faible', 'niedrig'],
    ['medium', 'med', 'mid', 'moderate', 'balanced', 'standard', 'default', 'normal', '中', '中等', '标准', '標準', '均衡', '默认', '預設', '標準', '중간', '보통', 'medio', 'moyen', 'mittel'],
    ['high', 'deep', 'max', 'maximum', 'extended', 'heavy', '高', '深度', '最高', '强', '強', '높음', 'alto', 'élevé', 'hoch'],
    ['auto', 'dynamic', '自动', '自動', '动态', '動態', '자동', 'automático', 'automatique', 'automatisch'],
  ];

  const THINKING_TRIGGER_RE = /(思考等级|思考等級|思考程度|思考深度|推理等级|推理等級|推理深度|thinking\s*level|thinking\s*effort|reasoning\s*effort|reasoning\s*level|thinking\s*budget|思考レベル|사고\s*수준|nivel\s*de\s*(?:pensamiento|razonamiento)|niveau\s*de\s*réflexion|denkstufe)/i;

  function findModelSwitcherButton() {
    const adapter = currentAdapter();
    // 1) Explicit provider selectors
    for (const sel of adapter.modelSwitcherSelectors || []) {
      let els = [];
      try { els = Array.from(document.querySelectorAll(sel)); } catch (_) { els = []; }
      const visible = els.filter(isVisible);
      if (visible.length) return visible[0];
    }

    // 2) Locale-agnostic label match across visible buttons
    for (const btn of allButtons()) {
      if (btn.closest(MESSAGE_ANCESTOR_SEL)) continue;
      if (MODEL_SWITCHER_LABEL_RE.test(labelOf(btn))) return btn;
    }

    // 3) Structural / icon / input-bar & header proximity fallback
    const scopes = [
      getComposerScope(),
      document.querySelector('header, [role="banner"], .top-bar'),
    ].filter(Boolean);

    for (const scope of scopes) {
      const candidates = Array.from(scope.querySelectorAll('button, [role="button"]'))
        .filter(isVisible)
        .filter((b) => !b.closest(MESSAGE_ANCESTOR_SEL) && !isStopButton(b));
      for (const b of candidates) {
        const popup = b.getAttribute('aria-haspopup');
        const icon = iconName(b);
        const hasChevron = Boolean(
          popup === 'menu' || popup === 'listbox' || popup === 'true' || popup === 'dialog' ||
          /expand_more|arrow_drop_down|keyboard_arrow_down|chevron/.test(icon) ||
          b.querySelector('svg path[d*="M6 9"], svg path[d*="m6 9"]')
        );
        if (!hasChevron) continue;
        const txt = cleanButtonText(b) || normText(b.getAttribute('aria-label') || '');
        if (txt && txt.length >= 2 && txt.length <= 48 && KNOWN_MODEL_BADGE_RE.test(txt)) {
          return b;
        }
      }
    }
    return null;
  }

  function getActiveModelName(btn) {
    const el = btn || findModelSwitcherButton();
    if (!el) return null;
    const text = cleanButtonText(el) || normText(el.innerText || el.textContent || '');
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
        if (firstLine.startsWith(alias) && (firstLine.length <= 4 || /^[\u4e00-\u9fff](?:思考|等级|等級|程度|深度|\s|\(|（)/.test(firstLine))) {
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
    const m = t.match(/(?:^|\s)(高|中|低|最低|自动|自動|high|medium|low|minimal|auto|높음|중간|낮음)(?:\s|$)/i);
    return m && m[1] ? m[1].trim() : null;
  }

  function isItemSelected(el) {
    if (!el) return false;
    if (el.getAttribute('aria-checked') === 'true') return true;
    if (el.getAttribute('aria-selected') === 'true') return true;
    if (el.getAttribute('aria-pressed') === 'true') return true;
    if (el.getAttribute('data-state') === 'checked' || el.getAttribute('data-state') === 'on' || el.getAttribute('data-active') === 'true') return true;
    if (el.getAttribute('aria-current') && el.getAttribute('aria-current') !== 'false') return true;
    if (el.checked === true) return true;
    // Intentionally exclude bare `.active` because Gemini gem-menu-item uses `.active` for hover/focus!
    const cls = String(el.className || '');
    if (/(?:^|\s)(?:selected|is-selected|is-active|checked|mat-button-toggle-checked|mat-mdc-chip-selected|mat-mdc-radio-checked|mdc-list-item--selected|ds-toggle-selected)(?:\s|$)/i.test(cls)) {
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
        const text = normText(cleanButtonText(el) || el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '');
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
        const isTrigger = THINKING_TRIGGER_RE.test(item.text) && item.text.length <= 40;
        if (isTrigger) continue;
        const primaryScore = item.primaryLabel ? thinkingLevelMatchScore(item.primaryLabel, req) : 0;
        const score = primaryScore > 0 ? primaryScore : thinkingLevelMatchScore(item.text, req);
        if (score > 0 && (!best || score > best.score)) {
          best = { ...item, score };
        }
      }
      return best;
    };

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
      best = findBestThinkingItem(items);
    }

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

    // Direct input-bar chip fallback (e.g. DeepSeek "DeepThink (R1)" toggle chip when no dropdown exists)
    if (!switcher && reqModel) {
      const scope = getComposerScope();
      if (scope) {
        const chip = Array.from(scope.querySelectorAll('button, [role="button"], [role="switch"]'))
          .filter(isVisible)
          .find((b) => !isDisabled(b) && modelMatchScore(cleanButtonText(b) || labelOf(b), reqModel) >= 65);
        if (chip) {
          const already = isItemSelected(chip);
          if (!already) {
            try { chip.click(); } catch (_) { /* ignore */ }
            await sleep(250);
          }
          const lbl = cleanButtonText(chip) || reqModel;
          return {
            activeModel: lbl,
            activeThinkingLevel: null,
            modelSwitch: { requested: reqModel, activeModel: lbl, switched: !already, alreadySelected: already },
            thinkingSwitch: { requested: reqThinking || null, activeThinkingLevel: null, switched: false },
          };
        }
      }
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

  // ---------------------------------------------------------------------------
  // Deep Research / Canvas / Web Search Input-Bar Feature Mode Toggles
  // ---------------------------------------------------------------------------
  const MODE_MATCHERS = {
    deep_research: /(deep\s*research|深度研究|深入研究|ディープ\s*リサーチ|詳細調査|심층\s*리서치|딥\s*리서치|investigación\s*profunda|recherche\s*approfondie|tiefe\s*recherche)/i,
    canvas: /(\bcanvas\b|画布|畫布|キャンバス|캔버스|lienzo|canevas)/i,
    web_search: /(web\s*search|search\s*the\s*web|deepsearch|联网搜索|聯網搜尋|网页搜索|网络搜索|聯網|联网|ウェブ検索|웹\s*검색|búsqueda\s*web|recherche\s*web|websuche|^search$|^搜索$|^搜尋$)/i,
  };

  const TOOLS_MENU_TRIGGER_RE = /^(tools|toolbox|features|工具|功能|ツール|도구|herramientas|outils|werkzeuge)$/i;

  function normalizeMode(raw) {
    const s = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
    if (!s || s === 'default' || s === 'normal' || s === 'chat') return 'default';
    if (s === 'deep_research' || s === 'deepresearch' || s === 'research') return 'deep_research';
    if (s === 'canvas' || s === 'artifacts') return 'canvas';
    if (s === 'web_search' || s === 'websearch' || s === 'search') return 'web_search';
    return 'default';
  }

  async function selectInputMode(editor, requestedMode) {
    const mode = normalizeMode(requestedMode);
    if (mode === 'default') {
      return { requested: 'default', mode: 'default', switched: false };
    }
    const matcher = MODE_MATCHERS[mode];
    if (!matcher) {
      return { requested: mode, mode: 'default', switched: false };
    }

    const scope = getComposerScope(editor) || document.querySelector('main') || document.body;

    // 1) Check direct input-bar feature chips / toggle buttons first
    const composerControls = Array.from(scope.querySelectorAll(
      'button, [role="button"], [role="checkbox"], [role="switch"], mat-chip-option',
    ))
      .filter(isVisible)
      .filter((el) => !el.closest(MESSAGE_ANCESTOR_SEL) && !isStopButton(el));

    const directChip = composerControls.find((el) => {
      const txt = cleanButtonText(el);
      const lbl = labelOf(el);
      return (txt && txt.length <= 40 && matcher.test(txt)) || (lbl && matcher.test(lbl));
    });

    if (directChip && !isDisabled(directChip)) {
      const matchedLabel = cleanButtonText(directChip) || labelOf(directChip);
      if (isItemSelected(directChip)) {
        return { requested: mode, mode, matchedLabel, switched: false, alreadySelected: true, method: 'chip' };
      }
      try { directChip.click(); } catch (_) { /* ignore */ }
      await sleep(randInt(250, 450));
      return { requested: mode, mode, matchedLabel, switched: true, method: 'chip' };
    }

    // 2) Check input-bar Tools / Toolbox menu trigger (without triggering native file upload dialogs)
    const toolsTrigger = composerControls.find((el) => {
      if (isDisabled(el)) return false;
      if (el.querySelector('input[type="file"]')) return false;
      const tid = (el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '').toLowerCase();
      if (tid === 'composer-plus-btn' || tid.includes('tools-button') || tid.includes('toolbox')) return true;
      const txt = cleanButtonText(el);
      const aria = normText(el.getAttribute('aria-label') || '');
      return (txt && TOOLS_MENU_TRIGGER_RE.test(txt)) || (aria && TOOLS_MENU_TRIGGER_RE.test(aria));
    });

    if (toolsTrigger) {
      try { toolsTrigger.click(); } catch (_) { /* ignore */ }
      await sleep(randInt(220, 360));
      const menuItems = findOverlayInteractiveItems(toolsTrigger);
      const match = menuItems.find((item) => !item.disabled && (matcher.test(item.text) || (item.ariaLabel && matcher.test(item.ariaLabel))));
      if (match) {
        if (!match.selected) {
          try { match.el.click(); } catch (_) { /* ignore */ }
          await sleep(randInt(250, 450));
        }
        await closeOverlays(toolsTrigger);
        return {
          requested: mode,
          mode,
          matchedLabel: match.text.slice(0, 60),
          switched: !match.selected,
          alreadySelected: match.selected,
          method: 'toolsMenu',
        };
      }
      await closeOverlays(toolsTrigger);
    }

    // 3) Fallback for Gemini Deep Research listed inside the model switcher menu
    if (mode === 'deep_research') {
      const switcher = findModelSwitcherButton();
      const curName = getActiveModelName(switcher);
      if (curName && matcher.test(curName)) {
        return { requested: mode, mode, matchedLabel: curName, switched: false, alreadySelected: true, method: 'modelMenu' };
      }
      if (switcher) {
        const items = await openModelMenu(switcher);
        const match = items.find((item) => !item.disabled && matcher.test(item.text));
        if (match) {
          try { match.el.click(); } catch (_) { /* ignore */ }
          await sleep(randInt(260, 460));
          await closeOverlays(switcher);
          return { requested: mode, mode, matchedLabel: match.text.slice(0, 60), switched: true, method: 'modelMenu' };
        }
        await closeOverlays(switcher);
      }
    }

    return { requested: mode, mode, switched: false, notFound: true };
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
    const scope = getComposerScope(editor) || (editor && editor.closest('main'));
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
    const sel = '[role="progressbar"], mat-progress-spinner, mat-progress-bar, [aria-label*="uploading" i], [aria-label*="上传中"], [aria-label*="上傳中"]';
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
      editor.focus();
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(f);
      let dispatched = 'paste';
      try {
        const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        editor.dispatchEvent(pasteEv);
      } catch (_) {
        dispatched = 'drop';
        const dropTarget = getComposerScope(editor) || editor;
        dropTarget.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
        dropTarget.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        dropTarget.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      }
      for (const f of files) results.push({ name: f.name, size: f.size, type: f.type, method: dispatched });
    } else {
      throw new BridgeError('UPLOAD_FAILED', '页面未找到文件输入框或编辑器，无法上传附件');
    }

    await sleep(randInt(900, 1500));
    const uploadWaitStart = now();
    while (now() - uploadWaitStart < 15000 && hasActiveUploadIndicator()) {
      await sleep(300);
    }
    return results;
  }

  // ---------------------------------------------------------------------------
  // Prompt Insertion & Real-Time Streaming Execution
  // ---------------------------------------------------------------------------
  async function insertPrompt(editor, prompt) {
    editor.focus();
    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      const proto = editor.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(editor, prompt);
      else editor.value = prompt;
      try {
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      } catch (_) {
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      }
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
      try {
        document.execCommand('selectAll', false);
        document.execCommand('delete', false);
      } catch (_) { /* ignore */ }
      try { document.execCommand('insertText', false, prompt); } catch (_) { /* ignore */ }
      await sleep(randInt(110, 220));
      cur = editor.innerText || editor.textContent || '';
      ok = normText(cur).includes(normText(prompt));
    }

    // Lexical / ProseMirror paste fallback before raw textContent write
    if (!ok) {
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', prompt);
        const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        editor.dispatchEvent(pasteEv);
        method = 'clipboardPaste';
      } catch (_) { /* ignore */ }
      await sleep(randInt(110, 220));
      cur = editor.innerText || editor.textContent || '';
      ok = normText(cur).includes(normText(prompt));
    }

    if (!ok) {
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
      throw new BridgeError('INPUT_FAILED', '未能把文本写入 ' + currentAdapter().label + ' 输入框（编辑器内容与 prompt 不一致）', {
        provider: currentProvider(), editor: describe(editor), gotPreview: String(cur).slice(0, 120),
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

  async function askInner(payload, cmdId) {
    const prompt = String(payload && payload.prompt != null ? payload.prompt : '');
    const timeoutMs = Math.min(1200000, Math.max(5000, Number(payload && payload.timeoutMs) || 180000));
    const newChat = !!(payload && payload.newChat === true);
    const stableMs = Math.min(10000, Math.max(400, Number(payload && payload.stableMs) || 1200));
    const doneMarker = (payload && typeof payload.doneMarker === 'string') ? payload.doneMarker : '';
    const toolGapMs = Math.min(60000, Math.max(3000, Number(payload && payload.toolGapMs) || 15000));
    const requestedMode = normalizeMode(payload && payload.mode);
    const t0 = now();
    const overallDeadline = t0 + timeoutMs;

    if (!prompt.trim()) throw new BridgeError('EMPTY_PROMPT', 'prompt 为空');

    let lastProgressAt = 0;
    let lastProgressPhase = '';
    const emitProgress = (phase, { partialText = '', thoughtSummary = '', force = false } = {}) => {
      if (!cmdId) return;
      const t = now();
      if (!force && phase === lastProgressPhase && t - lastProgressAt < 1000) return;
      lastProgressAt = t;
      lastProgressPhase = phase;
      const fullLen = typeof partialText === 'string' ? partialText.length : 0;
      const cappedPartial = fullLen > 1500 ? partialText.slice(-1500) : partialText;
      const cappedThought = typeof thoughtSummary === 'string' && thoughtSummary.length > 1000
        ? thoughtSummary.slice(-1000)
        : (thoughtSummary || '');
      try {
        chrome.runtime.sendMessage({
          type: 'gb-task-progress',
          cmdId,
          provider: currentProvider(),
          phase,
          textLen: fullLen,
          partialText: cappedPartial,
          thoughtSummary: cappedThought,
          elapsedMs: t - t0,
        }, () => { void chrome.runtime.lastError; });
      } catch (_) { /* ignore */ }
    };

    // 0) Fail fast if page is gated by CAPTCHA or explicit login screen
    const preIssue = classifyPageBlockingIssue();
    if (preIssue && (preIssue.code === 'CAPTCHA_REQUIRED' || preIssue.code === 'AUTH_REQUIRED')) {
      throw new BridgeError(preIssue.code, preIssue.message, preIssue.data);
    }

    // 1) Never block 180s on a busy human tab: fail fast if another generation is active.
    {
      const isFreshOrIsolated = !!(payload && (payload._freshTab === true || payload.isolateTab === true));
      const maxBusyWaitMs = isFreshOrIsolated ? 2500 : Math.min(timeoutMs, 8000);
      const waitStart = now();
      while (findStopButtons().length > 0) {
        if (now() - waitStart > maxBusyWaitMs) {
          throw new BridgeError('BUSY', '页面正在生成上一条回复，拒绝抢占忙碌标签页', {
            provider: currentProvider(),
            url: location.href,
            isGenerating: true,
          });
        }
        await sleep(250);
      }
    }

    // 2) Optionally start a fresh chat so previous context does not pollute the answer.
    // When running in a brand-new tab opened at /app or /new (payload._freshTab === true),
    // skip redundant "发起新对话" click if the editor is already empty and responseCount === 0.
    let newChatClicked = false;
    if (newChat) {
      let skipRedundantNewChat = false;
      if (payload && payload._freshTab === true) {
        const mountStart = now();
        while (!findEditor() && now() - mountStart < 4000) {
          const blocking = classifyPageBlockingIssue();
          if (blocking && (blocking.code === 'CAPTCHA_REQUIRED' || blocking.code === 'AUTH_REQUIRED')) break;
          await sleep(180);
        }
        const freshEd = findEditor();
        const responseCount = getResponseElements().length;
        if (freshEd && isEditorEmpty(freshEd) && responseCount === 0) {
          skipRedundantNewChat = true;
        }
      }
      if (!skipRedundantNewChat) {
        let btn = null;
        const waitBtnStart = now();
        while (now() - waitBtnStart < 2500) {
          const list = findNewChatButtons();
          if (list.length) { btn = list[0]; break; }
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
    }

    // 3) Wait for the prompt box.
    let editor = null;
    {
      const start = now();
      while (now() - start < Math.min(20000, Math.max(3000, overallDeadline - now()))) {
        const blocking = classifyPageBlockingIssue();
        if (blocking && (blocking.code === 'CAPTCHA_REQUIRED' || blocking.code === 'AUTH_REQUIRED')) {
          throw new BridgeError(blocking.code, blocking.message, blocking.data);
        }
        editor = findEditor();
        if (editor) break;
        await sleep(randInt(250, 600));
      }
    }
    if (!editor) {
      const blocking = classifyPageBlockingIssue();
      if (blocking) throw new BridgeError(blocking.code, blocking.message, blocking.data);
      throw new BridgeError('NO_EDITOR', '未找到 ' + currentAdapter().label + ' 输入框（可能未登录、页面未加载完成或前端已改版）', {
        provider: currentProvider(), url: location.href, title: document.title, probe: probe(),
      });
    }

    const baseline = new Set(getResponseElements());
    const newResponses = () => getResponseElements().filter((e) => !baseline.has(e));
    const baselineAlerts = collectVisibleAlertTexts();

    // 3.2) Optional model / thinking level & input-bar mode selection.
    if ((payload && (payload.model || payload.thinkingLevel)) || requestedMode !== 'default') {
      emitProgress('selecting_model', { force: true });
    }
    const modelAndThinking = await selectModelAndThinking(
      payload && payload.model,
      payload && payload.thinkingLevel,
    );
    editor = findEditor() || editor;
    const modeResult = await selectInputMode(editor, requestedMode);
    editor = findEditor() || editor;

    // 3.5) Optional multimodal file attachments upload.
    if (Array.isArray(payload && payload.attachments) && payload.attachments.length > 0) {
      emitProgress('uploading', { force: true });
    }
    const uploadedAttachments = await uploadAttachments(editor, payload && payload.attachments);
    editor = findEditor() || editor;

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
      const sendBlocking = classifyPageBlockingIssue({ baselineAlerts });
      if (sendBlocking) {
        throw new BridgeError(sendBlocking.code, sendBlocking.message, sendBlocking.data);
      }
      throw new BridgeError('SEND_FAILED', '未能确认消息已发出（发送按钮不可用或页面结构已变化）', {
        provider: currentProvider(), clicked, enterTried, insertMethod: insertInfo.method, probe: probe(),
      });
    }

    // 6.5) Two-stage launch signal: notify background.js immediately upon prompt submission
    // so it releases the per-provider launch gate while this tab continues generating in parallel.
    {
      const provider = currentProvider();
      try {
        Promise.resolve(
          chrome.runtime.sendMessage({ type: 'gb-ask-submitted', cmdId, provider, url: location.href }),
        ).catch(() => {});
      } catch (_) { /* ignore */ }
    }

    // 7) Wait for the new response to appear, stream telemetry, handle cards, and settle.
    let lastText = '';
    let lastThought = '';
    let lastChangeAt = 0;
    let firstSeenAt = 0;
    let lastMarkerSeen = false;
    const debug = (payload && payload.debug) ? { samples: [], snapshots: [] } : null;
    let dbgLastSnap = 0;
    const autoAllowSuppressed = !!(payload && payload.autoAllow === false);
    const readOnlyTask = !!(payload && payload.readOnly === true);
    let readOnlyBlockedFirstSeenAt = 0;

    for (;;) {
      const fresh = newResponses();
      const stopsNow = findStopButtons();
      const stopNow = stopsNow.length > 0;
      const researchBusy = hasActiveDeepResearchIndicator(fresh);
      const toolBusy = hasActiveToolCallIndicator(fresh);
      const tNow = now();

      // Check for newly surfaced quota / model-cap / auth / CAPTCHA banners
      if (!stopNow) {
        const runtimeIssue = classifyPageBlockingIssue({ baselineAlerts, requireFreshAlert: true });
        if (runtimeIssue) {
          throw new BridgeError(runtimeIssue.code, runtimeIssue.message, {
            ...runtimeIssue.data,
            partialText: lastText,
            url: location.href,
          });
        }
      }

      const readOnlyBlocked = (!autoAllowSuppressed && readOnlyTask)
        ? findPendingReadOnlyBlockedPrompt(fresh)
        : null;
      if (readOnlyBlocked) {
        recordReadOnlyBlockedPrompt(readOnlyBlocked, 'watcher');
        if (!readOnlyBlockedFirstSeenAt) readOnlyBlockedFirstSeenAt = tNow;
        if (!stopNow || tNow - readOnlyBlockedFirstSeenAt >= 2500) {
          const decision = readOnlyBlocked.readOnlyDecision || {};
          throw new BridgeError(
            'NEEDS_APPROVAL',
            'readOnly 模式已拦截自动允许: ' + (decision.reason || readOnlyBlocked.contextText.slice(0, 160)),
            {
              interactiveCard: {
                kind: 'approval',
                subkind: readOnlyBlocked.kind || 'permission',
                prompt: readOnlyBlocked.contextText,
                options: readOnlyBlocked.options || [],
                blockedByReadOnly: true,
                readOnlyDecision: decision,
              },
              blockedByReadOnly: true,
              readOnlyDecision: decision,
              autoAllowed: autoAllowEventsSince(t0),
              partialText: lastText,
              url: location.href,
              provider: currentProvider(),
            },
          );
        }
      } else {
        readOnlyBlockedFirstSeenAt = 0;
      }

      const pendingPerm = (autoAllowSuppressed || readOnlyBlocked) ? null : findPendingAutoAllowControl();
      const pendingPlan = (autoAllowSuppressed || readOnlyTask) ? null : findDeepResearchPlanCard(fresh);
      if (!autoAllowSuppressed && (pendingPerm || pendingPlan)) {
        requestAutoAllowScan();
      }

      // When autoAllow === false, throw NEEDS_APPROVAL immediately if an approval/plan card is waiting
      if (autoAllowSuppressed && !stopNow) {
        const approval = detectPendingApprovalCard(fresh);
        if (approval) {
          throw new BridgeError('NEEDS_APPROVAL', approval.summary, {
            interactiveCard: approval.card,
            partialText: lastText,
            url: location.href,
            provider: currentProvider(),
          });
        }
      }

      // If an interactive multi-choice / questionnaire clarification card is waiting for user input, throw NEEDS_INPUT
      if (!stopNow && !researchBusy) {
        const clarification = detectClarificationCard(fresh);
        if (clarification && (lastChangeAt === 0 || tNow - lastChangeAt >= Math.min(stableMs, 900))) {
          throw new BridgeError('NEEDS_INPUT', clarification.summary, {
            interactiveCard: clarification.card,
            partialText: lastText,
            url: location.href,
            provider: currentProvider(),
          });
        }
      }

      const latestEl = fresh.length ? fresh[fresh.length - 1] : null;
      const thoughtNow = latestEl ? extractThoughtSummary(latestEl) : '';
      if (thoughtNow) lastThought = thoughtNow;

      if (debug) {
        if (debug.samples.length < 800) {
          debug.samples.push({
            t: tNow - t0, stop: stopsNow.length, stopLabels: stopsNow.map(labelOf).slice(0, 3),
            fresh: fresh.length, textLen: latestEl ? extractResponseText(latestEl).length : 0,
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

      if (latestEl) {
        const text = extractResponseText(latestEl);
        if (text) {
          const t = now();
          if (!firstSeenAt) firstSeenAt = t;
          if (text !== lastText) { lastText = text; lastChangeAt = t; }
          const markerSeen = !!(doneMarker && text.includes(doneMarker));
          lastMarkerSeen = markerSeen;

          const phase = (pendingPerm || pendingPlan || toolBusy)
            ? 'tool_calling'
            : 'generating';
          emitProgress(phase, { partialText: lastText, thoughtSummary: lastThought });

          const pendingAutoAction = !autoAllowSuppressed && (
            Boolean(pendingPerm) ||
            Boolean(pendingPlan) ||
            Boolean(autoAllowState.timer) ||
            autoAllowState.clicking
          );
          const clickGraceMs = autoAllowState.lastClickedKind === 'deep_research_plan' ? 8000 : 4000;
          const autoAllowQuiet = autoAllowState.lastClickedAt === 0 || t - autoAllowState.lastClickedAt >= clickGraceMs;
          const busyNow = stopNow || researchBusy || toolBusy || pendingAutoAction;

          let settled;
          if (doneMarker) {
            if (markerSeen) {
              settled = !busyNow && t - lastChangeAt >= stableMs && t - firstSeenAt >= 500 && autoAllowQuiet;
            } else {
              settled = !busyNow && t - lastChangeAt >= toolGapMs && autoAllowQuiet;
            }
          } else {
            settled = !busyNow && t - lastChangeAt >= stableMs && t - firstSeenAt >= 500 && autoAllowQuiet;
          }

          if (settled) {
            const finalBundle = extractResponseBundle(latestEl);
            const finalText = finalBundle.text || lastText;
            emitProgress('generating', { partialText: finalText, thoughtSummary: lastThought, force: true });
            return {
              text: finalText,
              provider: currentProvider(),
              activeModel: (modelAndThinking && modelAndThinking.activeModel) || getActiveModelName(),
              activeThinkingLevel: (modelAndThinking && modelAndThinking.activeThinkingLevel) || undefined,
              mode: modeResult.mode,
              modeSwitch: modeResult.requested !== 'default' ? modeResult : undefined,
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
              citations: finalBundle.citations,
              artifacts: finalBundle.artifacts,
              images: finalBundle.images,
              interactiveCard: null,
              thoughtSummary: lastThought || undefined,
              debug: debug || undefined,
            };
          }
        } else {
          const phase = (pendingPerm || pendingPlan || toolBusy) ? 'tool_calling' : 'thinking';
          emitProgress(phase, { partialText: '', thoughtSummary: lastThought });
        }
      } else {
        const phase = (pendingPerm || pendingPlan || toolBusy) ? 'tool_calling' : 'thinking';
        emitProgress(phase, { partialText: '', thoughtSummary: lastThought });
      }

      if (now() > overallDeadline) {
        const timeoutBlocking = classifyPageBlockingIssue({ baselineAlerts });
        if (timeoutBlocking) {
          throw new BridgeError(timeoutBlocking.code, timeoutBlocking.message, {
            ...timeoutBlocking.data,
            partialText: lastText,
            url: location.href,
          });
        }
        throw new BridgeError('TIMEOUT', '等待 ' + currentAdapter().label + ' 回复超时（' + timeoutMs + 'ms）', {
          provider: currentProvider(),
          partialText: lastText,
          thoughtSummary: lastThought || undefined,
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

  // Wrapper: `autoAllow:false` pauses the persistent watcher and `readOnly:true` enforces fail-closed
  // read-only tool allowlisting for the duration of this ask.
  async function ask(payload, cmdId) {
    const suppress = !!(payload && payload.autoAllow === false);
    const readOnly = !!(payload && payload.readOnly === true);
    if (suppress) autoAllowState.suppressCount += 1;
    if (readOnly) autoAllowState.readOnlyCount += 1;
    try {
      return await askInner(payload, cmdId);
    } finally {
      if (readOnly) {
        autoAllowState.readOnlyCount = Math.max(0, autoAllowState.readOnlyCount - 1);
      }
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
  function enqueueAsk(payload, cmdId) {
    return enqueueExclusive(() => ask(payload, cmdId));
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'gb-cmd') return;
    if (sender && sender.id && sender.id !== chrome.runtime.id) return;
    const { id, cmd, payload } = msg;
    let p;
    if (cmd === 'ping') {
      const provider = currentProvider();
      p = Promise.resolve({
        ok: true,
        pong: true,
        t: now(),
        url: location.href,
        provider,
        version: '0.5.2',
        isGenerating: findStopButtons().length > 0,
        hasEditor: Boolean(findEditor()),
      });
    } else if (cmd === 'probe') {
      if (payload && (payload.probeModelMenu || payload.probeModels)) {
        p = enqueueExclusive(async () => {
          const base = probe();
          base.modelMenu = await probeModelMenuDetails();
          return base;
        });
      } else {
        p = Promise.resolve().then(() => probe());
      }
    } else if (cmd === 'ask') {
      p = enqueueAsk(payload || {}, id);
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

  globalThis.__gbContentDebug = {
    READ_ONLY_SAFE_TOOLS,
    READ_ONLY_DENY_TOOLS,
    classifyReadOnlyPermissionPrompt,
    isReadOnlyActive,
    autoAllowState,
    findPendingAutoAllowControl,
    findPendingReadOnlyBlockedPrompt,
    recordReadOnlyBlockedPrompt,
    findNextAutoActionTarget,
    runScheduledAutoAllow,
    clickPermission,
    inferCodeMeta,
    extractRawCodeText,
    convertDomToBundle,
    extractResponseBundle,
  };

  // Start the always-on watcher immediately upon injection.
  startAutoAllowWatcher();
})();
