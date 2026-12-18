// OpenAI & Anthropic Compatible Local HTTP Gateway for Gemini Bridge (v0.5.1).
// Exposes:
//   - GET  /v1/models
//   - GET  /v1/models/:id
//   - POST /v1/chat/completions       (OpenAI JSON + stream: true SSE)
//   - POST /v1/messages               (Anthropic Messages JSON + stream: true SSE with thinking blocks)
//   - POST /v1/messages/count_tokens  (Anthropic token estimation)
// Maps conversation root / user hash to a deterministic workerId so multi-turn IDE chats reuse the same browser tab.

import crypto from 'node:crypto';

const MODEL_CREATED_TS = 1735689600;

export const GATEWAY_MODELS = [
  { id: 'gemini', provider: 'gemini', description: 'Gemini Web (active tab model)' },
  { id: 'gemini-pro', provider: 'gemini', webModel: 'pro', description: 'Gemini Web Pro tier' },
  { id: 'gemini-thinking', provider: 'gemini', webModel: 'thinking', description: 'Gemini Web Thinking / Deep Think tier' },
  { id: 'gemini-fast', provider: 'gemini', webModel: 'fast', description: 'Gemini Web Fast tier' },
  { id: 'gemini-deep-research', provider: 'gemini', mode: 'deep_research', description: 'Gemini Deep Research mode' },
  { id: 'chatgpt', provider: 'chatgpt', description: 'ChatGPT Web (active tab model)' },
  { id: 'chatgpt-4o', provider: 'chatgpt', webModel: 'GPT-4o', description: 'ChatGPT Web GPT-4o' },
  { id: 'chatgpt-o3', provider: 'chatgpt', webModel: 'o3', description: 'ChatGPT Web o3 reasoning' },
  { id: 'chatgpt-deep-research', provider: 'chatgpt', mode: 'deep_research', description: 'ChatGPT Deep Research mode' },
  { id: 'claude', provider: 'claude', description: 'Claude.ai Web (active tab model)' },
  { id: 'claude-sonnet', provider: 'claude', webModel: 'Sonnet', description: 'Claude.ai Web Sonnet' },
  { id: 'claude-opus', provider: 'claude', webModel: 'Opus', description: 'Claude.ai Web Opus' },
  { id: 'deepseek', provider: 'deepseek', description: 'DeepSeek Web (active tab model)' },
  { id: 'deepseek-r1', provider: 'deepseek', thinkingLevel: 'high', description: 'DeepSeek Web DeepThink (R1)' },
  { id: 'kimi', provider: 'kimi', description: 'Kimi Web (active tab model)' },
  { id: 'grok', provider: 'grok', description: 'Grok Web (active tab model)' },
];

export function resolveGatewayModel(rawModel, defaultProvider = 'gemini') {
  const raw = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim() : defaultProvider;
  const lower = raw.toLowerCase();

  // 1. Exact preset match
  const exact = GATEWAY_MODELS.find((m) => m.id === lower);
  if (exact) {
    return {
      requestedModel: raw,
      provider: exact.provider,
      webModel: exact.webModel,
      mode: exact.mode,
      thinkingLevel: exact.thinkingLevel,
    };
  }

  // 2. Explicit "provider/model" or "provider:model" syntax
  const slashMatch = raw.match(/^(gemini|google|chatgpt|openai|claude|anthropic|deepseek|kimi|moonshot|grok|xai)[/:](.+)$/i);
  if (slashMatch) {
    const pRaw = slashMatch[1].toLowerCase();
    const subModel = slashMatch[2].trim();
    const provider =
      pRaw === 'google' ? 'gemini' :
      pRaw === 'openai' ? 'chatgpt' :
      pRaw === 'anthropic' ? 'claude' :
      pRaw === 'moonshot' ? 'kimi' :
      pRaw === 'xai' ? 'grok' : pRaw;
    return {
      requestedModel: raw,
      provider,
      webModel: subModel || undefined,
      mode: undefined,
      thinkingLevel: undefined,
    };
  }

  // 3. Mode suffix heuristics
  let mode;
  if (lower.endsWith('-deep-research') || lower.includes('deep_research')) mode = 'deep_research';
  else if (lower.endsWith('-canvas')) mode = 'canvas';
  else if (lower.endsWith('-web-search') || lower.includes('web_search')) mode = 'web_search';

  // 4. Family prefix heuristics (avoid forcing rigid webModel strings for generic SDK model IDs like claude-3-5-sonnet-20241022)
  if (lower.startsWith('claude') || lower.startsWith('anthropic')) {
    return { requestedModel: raw, provider: 'claude', webModel: undefined, mode, thinkingLevel: undefined };
  }
  if (lower.startsWith('gpt-') || lower.startsWith('chatgpt') || /^o[134](-|$)/.test(lower)) {
    return { requestedModel: raw, provider: 'chatgpt', webModel: undefined, mode, thinkingLevel: undefined };
  }
  if (lower.startsWith('deepseek')) {
    const thinkingLevel = lower.includes('reasoner') || lower.includes('r1') ? 'high' : undefined;
    return { requestedModel: raw, provider: 'deepseek', webModel: undefined, mode, thinkingLevel };
  }
  if (lower.startsWith('kimi') || lower.startsWith('moonshot')) {
    return { requestedModel: raw, provider: 'kimi', webModel: undefined, mode, thinkingLevel: undefined };
  }
  if (lower.startsWith('grok')) {
    return { requestedModel: raw, provider: 'grok', webModel: undefined, mode, thinkingLevel: undefined };
  }
  if (lower.startsWith('gemini')) {
    let webModel;
    if (lower.includes('flash') || lower.includes('fast')) webModel = 'fast';
    else if (lower.includes('thinking')) webModel = 'thinking';
    else if (lower.includes('pro')) webModel = 'pro';
    return { requestedModel: raw, provider: 'gemini', webModel, mode, thinkingLevel: undefined };
  }

  return {
    requestedModel: raw,
    provider: defaultProvider,
    webModel: undefined,
    mode,
    thinkingLevel: undefined,
  };
}

export function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
          parts.push(block.text);
        } else if (block.type === 'tool_result') {
          const inner = extractContentText(block.content);
          if (inner) parts.push(`[Tool Result${block.tool_use_id ? ' ' + block.tool_use_id : ''}]\n${inner}`);
        } else if (block.type === 'tool_use') {
          parts.push(`[Tool Call: ${block.name || 'tool'}]\n${JSON.stringify(block.input || {})}`);
        } else if (typeof block.content === 'string') {
          parts.push(block.content);
        }
      }
    }
    return parts.join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

function estimateTokens(text) {
  const s = typeof text === 'string' ? text : '';
  if (!s) return 1;
  return Math.max(1, Math.ceil(Buffer.byteLength(s, 'utf8') / 4));
}

function stripDoneMarker(text, doneMarker) {
  if (typeof text !== 'string') return '';
  let out = text;
  if (doneMarker) {
    const escaped = doneMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\n?${escaped}\\s*$`), '');
  }
  out = out.replace(/\n?<<TASK_DONE>>\s*$/, '');
  return out;
}

function computeTextDelta(emitted, candidate) {
  if (typeof candidate !== 'string' || !candidate) return { delta: '', nextEmitted: emitted };
  if (!emitted) return { delta: candidate, nextEmitted: candidate };
  if (candidate.startsWith(emitted)) {
    const delta = candidate.slice(emitted.length);
    return { delta, nextEmitted: candidate };
  }
  // Sliding-window suffix/prefix overlap check (when partialText is capped to latest ~1500 chars)
  const maxOverlap = Math.min(emitted.length, candidate.length);
  for (let len = maxOverlap; len >= 12; len--) {
    if (emitted.endsWith(candidate.slice(0, len))) {
      const delta = candidate.slice(len);
      return { delta, nextEmitted: emitted + delta };
    }
  }
  return { delta: '', nextEmitted: emitted };
}

function computeFinalRemainingDelta(emitted, finalText) {
  if (typeof finalText !== 'string' || !finalText) return '';
  if (!emitted) return finalText;
  if (finalText === emitted) return '';
  if (finalText.startsWith(emitted)) {
    return finalText.slice(emitted.length);
  }
  const idx = finalText.indexOf(emitted);
  if (idx >= 0) {
    return finalText.slice(idx + emitted.length);
  }
  const { delta } = computeTextDelta(emitted, finalText);
  if (delta) return delta;
  if (!emitted.includes(finalText)) {
    return finalText;
  }
  return '';
}

function buildConversationPlan({
  req,
  body,
  provider,
  systemParts,
  messages,
  taskStore,
}) {
  const systemText = systemParts.map((s) => s.trim()).filter(Boolean).join('\n\n');
  const turns = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || 'user').toLowerCase();
    const text = extractContentText(m.content).trim();
    if (!text && role !== 'assistant') continue;
    if (role === 'system' || role === 'developer') continue;
    turns.push({ role, text });
  }

  const userTurns = turns.filter((t) => t.role === 'user' && t.text);
  if (!userTurns.length) {
    return { ok: false, error: 'messages must contain at least one non-empty user message' };
  }

  const firstUserText = userTurns[0].text;
  const hasAssistantTurn = turns.some((t) => t.role === 'assistant');

  // Collect trailing user messages after the last assistant message
  const trailingUserParts = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === 'assistant') break;
    if (turns[i].role === 'user' && turns[i].text) {
      trailingUserParts.unshift(turns[i].text);
    }
  }
  const latestUserPrompt = trailingUserParts.join('\n\n') || userTurns[userTurns.length - 1].text;

  // Determine deterministic workerId
  const headerWorkerId = typeof req.headers['x-worker-id'] === 'string' && req.headers['x-worker-id'].trim()
    ? req.headers['x-worker-id'].trim()
    : '';
  const bodyWorkerId = typeof body.workerId === 'string' && body.workerId.trim()
    ? body.workerId.trim()
    : '';
  const explicitUserKey = (typeof body.user === 'string' && body.user.trim())
    ? body.user.trim()
    : (body.metadata && typeof body.metadata.user_id === 'string' && body.metadata.user_id.trim()
      ? body.metadata.user_id.trim()
      : '');

  let workerId;
  let explicitSession = false;
  if (headerWorkerId || bodyWorkerId) {
    workerId = (headerWorkerId || bodyWorkerId).slice(0, 64);
    explicitSession = true;
  } else if (explicitUserKey) {
    const digest = crypto
      .createHash('sha256')
      .update(`${provider}\0user\0${explicitUserKey}`, 'utf8')
      .digest('hex')
      .slice(0, 10);
    workerId = `w-gw-${digest}`;
    explicitSession = true;
  } else {
    const digest = crypto
      .createHash('sha256')
      .update(`${provider}\0conv\0${systemText}\0${firstUserText}`, 'utf8')
      .digest('hex')
      .slice(0, 10);
    workerId = `w-gw-${digest}`;
  }

  const existingWorker = taskStore.getWorker(workerId);
  const canReuseExistingChat = Boolean(
    body.newChat !== true &&
    existingWorker &&
    existingWorker.geminiUrl &&
    (explicitSession || hasAssistantTurn)
  );

  let promptToSend;
  let newChat;
  if (canReuseExistingChat) {
    newChat = false;
    promptToSend = latestUserPrompt;
  } else {
    newChat = true;
    if (hasAssistantTurn) {
      const transcript = [];
      if (systemText) transcript.push(`[System Instructions]\n${systemText}`);
      for (const t of turns) {
        const label = t.role === 'assistant' ? 'Assistant' : 'User';
        transcript.push(`${label}:\n${t.text}`);
      }
      transcript.push('Please respond to the latest User message above.');
      promptToSend = transcript.join('\n\n');
    } else {
      promptToSend = systemText ? `${systemText}\n\n${latestUserPrompt}` : latestUserPrompt;
    }
  }

  const fullInputForTokenCount = [systemText, ...turns.map((t) => t.text)].filter(Boolean).join('\n');
  return {
    ok: true,
    workerId,
    newChat,
    prompt: promptToSend,
    inputTokenEstimate: estimateTokens(fullInputForTokenCount),
  };
}

function sendOpenAiError(sendJson, res, status, message, type = 'invalid_request_error', code = 'BAD_REQUEST') {
  sendJson(res, status, {
    ok: false,
    error: {
      message,
      type,
      code,
    },
  });
}

function sendAnthropicError(sendJson, res, status, message, type = 'invalid_request_error') {
  sendJson(res, status, {
    ok: false,
    type: 'error',
    error: {
      type,
      code: type.toUpperCase(),
      message,
    },
  });
}

export function createGatewayHandler({
  taskStore,
  submitGatewayTask,
  readJson,
  sendJson,
  defaultTimeoutMs = 600000,
}) {
  return async function handleGatewayRequest(req, res, pathname) {
    if (!pathname.startsWith('/v1/') && pathname !== '/v1') {
      return false;
    }

    // 1. GET /v1/models
    if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/v1/models/')) {
      sendJson(res, 200, {
        object: 'list',
        data: GATEWAY_MODELS.map((m) => ({
          id: m.id,
          object: 'model',
          created: MODEL_CREATED_TS,
          owned_by: 'gemini-bridge',
          provider: m.provider,
          description: m.description,
        })),
      });
      return true;
    }

    // GET /v1/models/:id
    const modelRetrieveMatch = req.method === 'GET' ? pathname.match(/^\/v1\/models\/([^/]+)$/) : null;
    if (modelRetrieveMatch) {
      const id = decodeURIComponent(modelRetrieveMatch[1]);
      const found = GATEWAY_MODELS.find((m) => m.id === id.toLowerCase());
      const resolved = resolveGatewayModel(id);
      sendJson(res, 200, {
        id: found ? found.id : id,
        object: 'model',
        created: MODEL_CREATED_TS,
        owned_by: 'gemini-bridge',
        provider: resolved.provider,
      });
      return true;
    }

    // 2. POST /v1/messages/count_tokens (Anthropic token count helper)
    if (req.method === 'POST' && (pathname === '/v1/messages/count_tokens' || pathname === '/v1/messages/count_tokens/')) {
      let body;
      try {
        body = await readJson(req);
      } catch (e) {
        const status = e && e.statusCode ? e.statusCode : 400;
        if (status === 415) {
          sendJson(res, 415, { ok: false, error: { code: 'INVALID_CONTENT_TYPE', message: 'Content-Type must be application/json' } });
        } else {
          sendAnthropicError(sendJson, res, status, String((e && e.message) || e));
        }
        return true;
      }
      const sysText = extractContentText(body && body.system);
      const msgs = Array.isArray(body && body.messages) ? body.messages : [];
      const msgText = msgs.map((m) => extractContentText(m && m.content)).join('\n');
      const toolsText = Array.isArray(body && body.tools) ? JSON.stringify(body.tools) : '';
      const inputTokens = estimateTokens([sysText, msgText, toolsText].filter(Boolean).join('\n'));
      sendJson(res, 200, { input_tokens: inputTokens });
      return true;
    }

    // 3. POST /v1/chat/completions (OpenAI compatible)
    if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/v1/chat/completions/')) {
      let body;
      try {
        body = await readJson(req);
      } catch (e) {
        const status = e && e.statusCode ? e.statusCode : 400;
        if (status === 415) {
          sendJson(res, 415, { ok: false, error: { code: 'INVALID_CONTENT_TYPE', message: 'Content-Type must be application/json' } });
        } else {
          sendOpenAiError(sendJson, res, status, String((e && e.message) || e));
        }
        return true;
      }

      if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || body.messages.length === 0) {
        sendOpenAiError(sendJson, res, 400, 'messages must be a non-empty array');
        return true;
      }

      const modelSpec = resolveGatewayModel(body.model, 'gemini');
      const provider = typeof body.provider === 'string' && body.provider.trim()
        ? body.provider.trim().toLowerCase()
        : modelSpec.provider;
      const systemParts = [];
      for (const m of body.messages) {
        if (m && (m.role === 'system' || m.role === 'developer')) {
          const txt = extractContentText(m.content);
          if (txt) systemParts.push(txt);
        }
      }

      const plan = buildConversationPlan({
        req,
        body,
        provider,
        systemParts,
        messages: body.messages,
        taskStore,
      });
      if (!plan.ok) {
        sendOpenAiError(sendJson, res, 400, plan.error);
        return true;
      }

      const thinkingLevel = (typeof body.reasoning_effort === 'string' && body.reasoning_effort.trim())
        ? body.reasoning_effort.trim()
        : ((typeof body.thinkingLevel === 'string' && body.thinkingLevel.trim()) ? body.thinkingLevel.trim() : modelSpec.thinkingLevel);
      const mode = (typeof body.mode === 'string' && body.mode.trim()) ? body.mode.trim() : modelSpec.mode;
      const timeoutMs = Number.isFinite(Number(body.timeoutMs)) ? Number(body.timeoutMs) : defaultTimeoutMs;

      const submitResp = await submitGatewayTask({
        prompt: plan.prompt,
        workerId: plan.workerId,
        provider,
        fallbackProviders: Array.isArray(body.fallbackProviders) ? body.fallbackProviders : undefined,
        model: modelSpec.webModel,
        thinkingLevel,
        mode,
        newChat: plan.newChat,
        doneMarker: '',
        promptPrefix: typeof body.promptPrefix === 'string' ? body.promptPrefix : '',
        timeoutMs,
      });

      if (!submitResp.body || !submitResp.body.ok) {
        const err = (submitResp.body && submitResp.body.error) || { code: 'GATEWAY_ERROR', message: 'Failed to enqueue gateway task' };
        sendOpenAiError(sendJson, res, submitResp.status || 500, err.message, 'api_error', err.code);
        return true;
      }

      const taskId = submitResp.body.data.taskId;
      const workerId = submitResp.body.data.workerId;
      const completionId = `chatcmpl-${taskId}`;
      const created = Math.floor(Date.now() / 1000);
      const stream = body.stream === true;

      if (!stream) {
        const abortCtrl = new AbortController();
        const onClose = () => { if (!res.writableEnded) abortCtrl.abort(); };
        res.on('close', onClose);
        try {
          const { task, timedOut } = await taskStore.waitForTask(taskId, timeoutMs, abortCtrl.signal);
          if (abortCtrl.signal.aborted || res.writableEnded || res.destroyed) return true;
          if (timedOut || !task) {
            sendOpenAiError(sendJson, res, 504, 'Timed out waiting for browser response', 'timeout_error', 'TIMEOUT');
            return true;
          }
          if (task.status !== 'done') {
            const err = task.error || { code: 'TASK_FAILED', message: `Task ended with status ${task.status}` };
            sendOpenAiError(sendJson, res, 502, err.message || 'Browser execution failed', 'upstream_error', err.code);
            return true;
          }
          const finalText = stripDoneMarker(task.text || '', task.doneMarker);
          const thoughtSummary = task.thoughtSummary || (task.progress && task.progress.thoughtSummary) || '';
          const completionTokens = estimateTokens(finalText);
          res.setHeader('x-gemini-bridge-worker-id', workerId);
          res.setHeader('x-gemini-bridge-task-id', taskId);
          sendJson(res, 200, {
            id: completionId,
            object: 'chat.completion',
            created,
            model: modelSpec.requestedModel,
            system_fingerprint: workerId,
            worker_id: workerId,
            task_id: taskId,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: finalText,
                  ...(thoughtSummary ? { reasoning_content: thoughtSummary } : {}),
                },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: plan.inputTokenEstimate,
              completion_tokens: completionTokens,
              total_tokens: plan.inputTokenEstimate + completionTokens,
            },
          });
        } finally {
          res.off('close', onClose);
        }
        return true;
      }

      // OpenAI SSE Streaming
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'x-gemini-bridge-worker-id': workerId,
        'x-gemini-bridge-task-id': taskId,
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      const writeChunk = (delta, finishReason = null) => {
        if (res.writableEnded || res.destroyed) return;
        const chunk = {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: modelSpec.requestedModel,
          system_fingerprint: workerId,
          worker_id: workerId,
          choices: [
            {
              index: 0,
              delta,
              finish_reason: finishReason,
            },
          ],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      };

      writeChunk({ role: 'assistant', content: '' }, null);

      let emittedText = '';
      let emittedThought = '';
      const unsubscribe = taskStore.subscribeTask(taskId, (evt) => {
        if (!evt || evt.type !== 'progress' || !evt.progress) return;
        const p = evt.progress;
        if (typeof p.thoughtSummary === 'string' && p.thoughtSummary) {
          const td = computeTextDelta(emittedThought, p.thoughtSummary);
          if (td.delta) {
            emittedThought = td.nextEmitted;
            writeChunk({ reasoning_content: td.delta }, null);
          }
        }
        if (typeof p.partialText === 'string' && p.partialText) {
          const cleanPartial = stripDoneMarker(p.partialText, '');
          const cd = computeTextDelta(emittedText, cleanPartial);
          if (cd.delta) {
            emittedText = cd.nextEmitted;
            writeChunk({ content: cd.delta }, null);
          }
        }
      });

      const keepalive = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(': keepalive\n\n');
        }
      }, 15000);
      if (keepalive.unref) keepalive.unref();

      const abortCtrl = new AbortController();
      const onClose = () => { if (!res.writableEnded) abortCtrl.abort(); };
      res.on('close', onClose);

      try {
        const { task, timedOut } = await taskStore.waitForTask(taskId, timeoutMs, abortCtrl.signal);
        if (abortCtrl.signal.aborted || res.writableEnded || res.destroyed) return true;
        if (timedOut || !task || task.status !== 'done') {
          const errMsg = timedOut
            ? '[Error: Timed out waiting for browser response]'
            : `[Error: ${(task && task.error && task.error.message) || 'Task failed'}]`;
          if (!emittedText) writeChunk({ content: errMsg }, null);
          writeChunk({}, 'stop');
          res.write('data: [DONE]\n\n');
          res.end();
          return true;
        }

        const finalText = stripDoneMarker(task.text || '', task.doneMarker);
        const remaining = computeFinalRemainingDelta(emittedText, finalText);
        if (remaining) {
          writeChunk({ content: remaining }, null);
        }
        writeChunk({}, 'stop');
        res.write('data: [DONE]\n\n');
        res.end();
      } finally {
        unsubscribe();
        clearInterval(keepalive);
        res.off('close', onClose);
      }
      return true;
    }

    // 4. POST /v1/messages (Anthropic Messages API)
    if (req.method === 'POST' && (pathname === '/v1/messages' || pathname === '/v1/messages/')) {
      let body;
      try {
        body = await readJson(req);
      } catch (e) {
        const status = e && e.statusCode ? e.statusCode : 400;
        if (status === 415) {
          sendJson(res, 415, { ok: false, error: { code: 'INVALID_CONTENT_TYPE', message: 'Content-Type must be application/json' } });
        } else {
          sendAnthropicError(sendJson, res, status, String((e && e.message) || e));
        }
        return true;
      }

      if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || body.messages.length === 0) {
        sendAnthropicError(sendJson, res, 400, 'messages must be a non-empty array');
        return true;
      }

      const modelSpec = resolveGatewayModel(body.model, 'gemini');
      const provider = typeof body.provider === 'string' && body.provider.trim()
        ? body.provider.trim().toLowerCase()
        : modelSpec.provider;

      const systemParts = [];
      if (body.system !== undefined) {
        const sysText = extractContentText(body.system);
        if (sysText) systemParts.push(sysText);
      }

      const plan = buildConversationPlan({
        req,
        body,
        provider,
        systemParts,
        messages: body.messages,
        taskStore,
      });
      if (!plan.ok) {
        sendAnthropicError(sendJson, res, 400, plan.error);
        return true;
      }

      let thinkingLevel = modelSpec.thinkingLevel;
      if (typeof body.thinkingLevel === 'string' && body.thinkingLevel.trim()) {
        thinkingLevel = body.thinkingLevel.trim();
      } else if (body.thinking && typeof body.thinking === 'object' && body.thinking.type === 'enabled') {
        const budget = Number(body.thinking.budget_tokens) || 0;
        thinkingLevel = budget >= 8000 ? 'high' : 'medium';
      }
      const mode = (typeof body.mode === 'string' && body.mode.trim()) ? body.mode.trim() : modelSpec.mode;
      const timeoutMs = Number.isFinite(Number(body.timeoutMs)) ? Number(body.timeoutMs) : defaultTimeoutMs;

      const submitResp = await submitGatewayTask({
        prompt: plan.prompt,
        workerId: plan.workerId,
        provider,
        fallbackProviders: Array.isArray(body.fallbackProviders) ? body.fallbackProviders : undefined,
        model: modelSpec.webModel,
        thinkingLevel,
        mode,
        newChat: plan.newChat,
        doneMarker: '',
        promptPrefix: typeof body.promptPrefix === 'string' ? body.promptPrefix : '',
        timeoutMs,
      });

      if (!submitResp.body || !submitResp.body.ok) {
        const err = (submitResp.body && submitResp.body.error) || { code: 'GATEWAY_ERROR', message: 'Failed to enqueue gateway task' };
        sendAnthropicError(sendJson, res, submitResp.status || 500, err.message, 'api_error');
        return true;
      }

      const taskId = submitResp.body.data.taskId;
      const workerId = submitResp.body.data.workerId;
      const msgId = `msg_${taskId.replace(/[^A-Za-z0-9]/g, '')}`;
      const stream = body.stream === true;

      if (!stream) {
        const abortCtrl = new AbortController();
        const onClose = () => { if (!res.writableEnded) abortCtrl.abort(); };
        res.on('close', onClose);
        try {
          const { task, timedOut } = await taskStore.waitForTask(taskId, timeoutMs, abortCtrl.signal);
          if (abortCtrl.signal.aborted || res.writableEnded || res.destroyed) return true;
          if (timedOut || !task) {
            sendAnthropicError(sendJson, res, 504, 'Timed out waiting for browser response', 'timeout_error');
            return true;
          }
          if (task.status !== 'done') {
            const err = task.error || { code: 'TASK_FAILED', message: `Task ended with status ${task.status}` };
            sendAnthropicError(sendJson, res, 502, err.message || 'Browser execution failed', 'api_error');
            return true;
          }

          const finalText = stripDoneMarker(task.text || '', task.doneMarker);
          const thoughtSummary = task.thoughtSummary || (task.progress && task.progress.thoughtSummary) || '';
          const outputTokens = estimateTokens(finalText);
          const contentBlocks = [];
          if (thoughtSummary) {
            contentBlocks.push({ type: 'thinking', thinking: thoughtSummary });
          }
          contentBlocks.push({ type: 'text', text: finalText });

          res.setHeader('x-gemini-bridge-worker-id', workerId);
          res.setHeader('x-gemini-bridge-task-id', taskId);
          sendJson(res, 200, {
            id: msgId,
            type: 'message',
            role: 'assistant',
            model: modelSpec.requestedModel,
            worker_id: workerId,
            task_id: taskId,
            content: contentBlocks,
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: {
              input_tokens: plan.inputTokenEstimate,
              output_tokens: outputTokens,
            },
          });
        } finally {
          res.off('close', onClose);
        }
        return true;
      }

      // Anthropic SSE Streaming
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'x-gemini-bridge-worker-id': workerId,
        'x-gemini-bridge-task-id': taskId,
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      const sendSse = (eventName, dataObj) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`);
      };

      sendSse('message_start', {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model: modelSpec.requestedModel,
          worker_id: workerId,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: plan.inputTokenEstimate,
            output_tokens: 0,
          },
        },
      });

      let nextBlockIndex = 0;
      let thinkingIndex = null;
      let thinkingOpen = false;
      let textIndex = null;
      let textOpen = false;
      let emittedThought = '';
      let emittedText = '';

      const ensureThinkingOpen = () => {
        if (textOpen) return false; // cannot reopen thinking once text block started
        if (!thinkingOpen) {
          thinkingIndex = nextBlockIndex++;
          thinkingOpen = true;
          sendSse('content_block_start', {
            type: 'content_block_start',
            index: thinkingIndex,
            content_block: { type: 'thinking', thinking: '' },
          });
        }
        return true;
      };

      const closeThinkingIfOpen = () => {
        if (thinkingOpen && thinkingIndex !== null) {
          sendSse('content_block_stop', { type: 'content_block_stop', index: thinkingIndex });
          thinkingOpen = false;
        }
      };

      const ensureTextOpen = () => {
        closeThinkingIfOpen();
        if (!textOpen) {
          textIndex = nextBlockIndex++;
          textOpen = true;
          sendSse('content_block_start', {
            type: 'content_block_start',
            index: textIndex,
            content_block: { type: 'text', text: '' },
          });
        }
      };

      const unsubscribe = taskStore.subscribeTask(taskId, (evt) => {
        if (!evt || evt.type !== 'progress' || !evt.progress) return;
        const p = evt.progress;
        if (typeof p.thoughtSummary === 'string' && p.thoughtSummary && !textOpen) {
          const td = computeTextDelta(emittedThought, p.thoughtSummary);
          if (td.delta && ensureThinkingOpen()) {
            emittedThought = td.nextEmitted;
            sendSse('content_block_delta', {
              type: 'content_block_delta',
              index: thinkingIndex,
              delta: { type: 'thinking_delta', thinking: td.delta },
            });
          }
        }
        if (typeof p.partialText === 'string' && p.partialText) {
          const cleanPartial = stripDoneMarker(p.partialText, '');
          const cd = computeTextDelta(emittedText, cleanPartial);
          if (cd.delta) {
            emittedText = cd.nextEmitted;
            ensureTextOpen();
            sendSse('content_block_delta', {
              type: 'content_block_delta',
              index: textIndex,
              delta: { type: 'text_delta', text: cd.delta },
            });
          }
        }
      });

      const keepalive = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          sendSse('ping', { type: 'ping' });
        }
      }, 15000);
      if (keepalive.unref) keepalive.unref();

      const abortCtrl = new AbortController();
      const onClose = () => { if (!res.writableEnded) abortCtrl.abort(); };
      res.on('close', onClose);

      try {
        const { task, timedOut } = await taskStore.waitForTask(taskId, timeoutMs, abortCtrl.signal);
        if (abortCtrl.signal.aborted || res.writableEnded || res.destroyed) return true;

        if (timedOut || !task || task.status !== 'done') {
          const errMsg = timedOut
            ? '[Error: Timed out waiting for browser response]'
            : `[Error: ${(task && task.error && task.error.message) || 'Task failed'}]`;
          ensureTextOpen();
          if (!emittedText) {
            sendSse('content_block_delta', {
              type: 'content_block_delta',
              index: textIndex,
              delta: { type: 'text_delta', text: errMsg },
            });
          }
          sendSse('content_block_stop', { type: 'content_block_stop', index: textIndex });
          sendSse('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: estimateTokens(emittedText || errMsg) },
          });
          sendSse('message_stop', { type: 'message_stop' });
          res.end();
          return true;
        }

        const finalThought = task.thoughtSummary || (task.progress && task.progress.thoughtSummary) || '';
        if (finalThought && !textOpen) {
          const remThought = computeFinalRemainingDelta(emittedThought, finalThought);
          if (remThought && ensureThinkingOpen()) {
            sendSse('content_block_delta', {
              type: 'content_block_delta',
              index: thinkingIndex,
              delta: { type: 'thinking_delta', thinking: remThought },
            });
          }
        }

        const finalText = stripDoneMarker(task.text || '', task.doneMarker);
        ensureTextOpen();
        const remText = computeFinalRemainingDelta(emittedText, finalText);
        if (remText) {
          sendSse('content_block_delta', {
            type: 'content_block_delta',
            index: textIndex,
            delta: { type: 'text_delta', text: remText },
          });
        }
        sendSse('content_block_stop', { type: 'content_block_stop', index: textIndex });
        sendSse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: estimateTokens(finalText) },
        });
        sendSse('message_stop', { type: 'message_stop' });
        res.end();
      } finally {
        unsubscribe();
        clearInterval(keepalive);
        res.off('close', onClose);
      }
      return true;
    }

    sendJson(res, 404, {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        type: 'not_found_error',
        message: `Unknown /v1 gateway endpoint: ${req.method} ${pathname}`,
      },
    });
    return true;
  };
}
