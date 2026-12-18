// Persistent worker & async task store for Gemini Bridge relay.
// Stores state.json and results/<taskId>.json under GB_STATE_DIR (default: <repo>/.gemini-bridge).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const STATE_DIR = process.env.GB_STATE_DIR
  ? path.resolve(process.env.GB_STATE_DIR)
  : path.join(ROOT, '.gemini-bridge');
export const RESULTS_DIR = path.join(STATE_DIR, 'results');
export const STATE_FILE = path.join(STATE_DIR, 'state.json');
export const AUDIT_LOG_FILE = path.join(STATE_DIR, 'mcp-audit.jsonl');

function cloneSettings(src) {
  if (!src || typeof src !== 'object' || Array.isArray(src)) return {};
  const out = { ...src };
  if (Array.isArray(src.workspaceProjects)) {
    out.workspaceProjects = src.workspaceProjects
      .filter((p) => p && typeof p === 'object')
      .map((p) => ({ name: p.name, path: p.path }));
  }
  return out;
}

export function isValidHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

export function generateTaskId() {
  return 't-' + crypto.randomBytes(6).toString('hex');
}

export function generateWorkerId() {
  return 'w-' + crypto.randomBytes(4).toString('hex');
}

export function isTerminalStatus(status) {
  return status === 'done' || status === 'failed' || status === 'blocked' || status === 'cancelled';
}

export function buildWrappedPrompt({ prompt, worktree, branch, resultFile, doneMarker, promptPrefix, requireResultFile }) {
  const prefix = typeof promptPrefix === 'string' ? promptPrefix.trim() : '';
  const needsContractFile = Boolean(worktree || requireResultFile);

  if (!needsContractFile) {
    const headerLines = [];
    if (prefix) headerLines.push(prefix);
    if (doneMarker) {
      headerLines.push(`When your answer is complete, end your final reply with ${doneMarker} on its own line.`);
    }
    if (!headerLines.length) return String(prompt);
    return headerLines.join('\n') + '\n\n' + prompt;
  }

  const lines = [];
  if (prefix) lines.push(prefix);
  lines.push('[Worker Execution Contract]');
  if (worktree) lines.push(`- Target worktree: ${worktree}`);
  if (branch) lines.push(`- Target branch: ${branch}`);
  if (resultFile) {
    lines.push(`- Before finishing, write a JSON summary file to: ${resultFile}`);
    lines.push('  Required JSON fields: { "status": "done"|"blocked"|"failed", "summary": "...", "filesChanged": [...], "testsRun": [...], "notes": "..." }');
  }
  if (doneMarker) {
    lines.push(`- When all work and file writes are complete, end your final reply with ${doneMarker} on its own line.`);
  }
  lines.push('');
  lines.push(prompt);
  return lines.join('\n');
}

export function readResultFileBestEffort(resultFile) {
  if (!resultFile || typeof resultFile !== 'string') return null;
  try {
    if (!fs.existsSync(resultFile)) return null;
    const raw = fs.readFileSync(resultFile, 'utf8').trim();
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

export class TaskStore {
  constructor({ stateDir = STATE_DIR } = {}) {
    this.stateDir = path.resolve(stateDir);
    this.resultsDir = path.join(this.stateDir, 'results');
    this.stateFile = path.join(this.stateDir, 'state.json');
    this.workers = new Map(); // workerId -> Worker
    this.tasks = new Map();   // taskId -> Task
    this.waiters = new Map(); // taskId -> Set<resolve>
    this.settings = {};       // persisted relay settings
    this.ensureDirs();
    this.load();
  }

  ensureDirs() {
    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.mkdirSync(this.resultsDir, { recursive: true });
  }

  defaultResultFile(taskId) {
    return path.join(this.resultsDir, `${taskId}.json`);
  }

  load() {
    if (!fs.existsSync(this.stateFile)) return;
    try {
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw);
      let dirty = false;
      if (parsed && typeof parsed === 'object') {
        if (parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)) {
          this.settings = cloneSettings(parsed.settings);
        }
        const workersList = Array.isArray(parsed.workers)
          ? parsed.workers
          : (parsed.workers && typeof parsed.workers === 'object' ? Object.values(parsed.workers) : []);
        for (const w of workersList) {
          if (w && typeof w.workerId === 'string') {
            this.workers.set(w.workerId, {
              workerId: w.workerId,
              provider: typeof w.provider === 'string' ? w.provider : 'gemini',
              model: typeof w.model === 'string' && w.model.trim() ? w.model.trim() : null,
              thinkingLevel: typeof w.thinkingLevel === 'string' && w.thinkingLevel.trim() ? w.thinkingLevel.trim() : null,
              geminiUrl: typeof w.geminiUrl === 'string' ? w.geminiUrl : null,
              worktree: typeof w.worktree === 'string' ? w.worktree : null,
              branch: typeof w.branch === 'string' ? w.branch : null,
              createdAt: Number(w.createdAt) || Date.now(),
              updatedAt: Number(w.updatedAt) || Date.now(),
              lastTaskId: typeof w.lastTaskId === 'string' ? w.lastTaskId : null,
              taskIds: Array.isArray(w.taskIds) ? w.taskIds.filter((x) => typeof x === 'string') : [],
            });
          }
        }
        const tasksList = Array.isArray(parsed.tasks)
          ? parsed.tasks
          : (parsed.tasks && typeof parsed.tasks === 'object' ? Object.values(parsed.tasks) : []);
        for (const t of tasksList) {
          if (t && typeof t.taskId === 'string') {
            const task = {
              taskId: t.taskId,
              workerId: typeof t.workerId === 'string' ? t.workerId : '',
              provider: typeof t.provider === 'string' ? t.provider : 'gemini',
              model: typeof t.model === 'string' && t.model.trim() ? t.model.trim() : null,
              activeModel: typeof t.activeModel === 'string' && t.activeModel.trim() ? t.activeModel.trim() : null,
              thinkingLevel: typeof t.thinkingLevel === 'string' && t.thinkingLevel.trim() ? t.thinkingLevel.trim() : null,
              activeThinkingLevel: typeof t.activeThinkingLevel === 'string' && t.activeThinkingLevel.trim() ? t.activeThinkingLevel.trim() : null,
              status: typeof t.status === 'string' ? t.status : 'failed',
              prompt: typeof t.prompt === 'string' ? t.prompt : '',
              wrappedPrompt: typeof t.wrappedPrompt === 'string' ? t.wrappedPrompt : '',
              worktree: typeof t.worktree === 'string' ? t.worktree : null,
              branch: typeof t.branch === 'string' ? t.branch : null,
              attachments: Array.isArray(t.attachments) ? t.attachments : [],
              uploadedAttachments: Array.isArray(t.uploadedAttachments) ? t.uploadedAttachments : [],
              resultFile: typeof t.resultFile === 'string' ? t.resultFile : this.defaultResultFile(t.taskId),
              doneMarker: typeof t.doneMarker === 'string' ? t.doneMarker : '',
              geminiUrl: typeof t.geminiUrl === 'string' ? t.geminiUrl : null,
              createdAt: Number(t.createdAt) || Date.now(),
              startedAt: t.startedAt != null ? Number(t.startedAt) : null,
              finishedAt: t.finishedAt != null ? Number(t.finishedAt) : null,
              text: typeof t.text === 'string' ? t.text : null,
              doneMarkerSeen: !!t.doneMarkerSeen,
              resultJson: t.resultJson ?? null,
              autoAllowed: Array.isArray(t.autoAllowed) ? t.autoAllowed : [],
              error: t.error ?? null,
            };
            // Tasks that were queued or running before a relay restart cannot resume in-flight.
            if (task.status === 'queued' || task.status === 'running') {
              task.status = 'failed';
              task.finishedAt = Date.now();
              task.error = { code: 'RELAY_RESTARTED', message: '中继进程已重启，未完成的任务已标记为失败' };
              dirty = true;
            }
            this.tasks.set(task.taskId, task);
          }
        }
      }
      if (dirty) this.save();
    } catch (_) {
      // Ignore corrupt state file and start fresh in memory
    }
  }

  save() {
    this.ensureDirs();
    const payload = JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      settings: this.settings,
      workers: Array.from(this.workers.values()),
      tasks: Array.from(this.tasks.values()),
    }, null, 2);
    const tmpFile = this.stateFile + '.tmp';
    try {
      fs.writeFileSync(tmpFile, payload, 'utf8');
      fs.renameSync(tmpFile, this.stateFile);
    } catch (_) {
      // Fallback for Windows transient rename lock
      try { fs.writeFileSync(this.stateFile, payload, 'utf8'); } catch (__) { /* ignore */ }
      try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (__) { /* ignore */ }
    }
  }

  getWorker(workerId) {
    return this.workers.get(workerId) || null;
  }

  listWorkers() {
    return Array.from(this.workers.values()).sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
  }

  workerCount() {
    return this.workers.size;
  }

  getPersistedSettings() {
    return cloneSettings(this.settings);
  }

  updateSettings(nextSettings, { save = true } = {}) {
    if (nextSettings && typeof nextSettings === 'object' && !Array.isArray(nextSettings)) {
      this.settings = cloneSettings(nextSettings);
      if (save) this.save();
    }
    return this.getPersistedSettings();
  }

  getActiveWorktree() {
    let active = null;
    for (const t of this.tasks.values()) {
      if (t.status === 'running' && typeof t.worktree === 'string' && t.worktree.trim()) {
        if (!active || (t.startedAt || t.createdAt) >= (active.startedAt || active.createdAt)) {
          active = t;
        }
      }
    }
    return active ? active.worktree.trim() : null;
  }

  getTask(taskId, { refreshResult = false } = {}) {
    const task = this.tasks.get(taskId) || null;
    if (!task) return null;
    if (refreshResult && task.resultFile) {
      const parsed = readResultFileBestEffort(task.resultFile);
      if (parsed !== null) {
        task.resultJson = parsed;
      }
    }
    return task;
  }

  isTerminalStatus(status) {
    return isTerminalStatus(status);
  }

  notifyWaiters(task) {
    if (!task || !task.taskId) return;
    const set = this.waiters.get(task.taskId);
    if (!set || set.size === 0) return;
    this.waiters.delete(task.taskId);
    for (const resolve of set) {
      try {
        resolve(task);
      } catch (_) { /* ignore */ }
    }
  }

  waitForTask(taskId, timeoutMs = 600000, signal = null) {
    const existing = this.getTask(taskId, { refreshResult: true });
    if (!existing) {
      return Promise.resolve({ task: null, timedOut: false });
    }
    if (isTerminalStatus(existing.status)) {
      return Promise.resolve({ task: existing, timedOut: false });
    }
    if (signal && signal.aborted) {
      return Promise.resolve({ task: existing, timedOut: false, aborted: true });
    }

    const waitMs = Math.max(1, Number(timeoutMs) || 600000);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        const set = this.waiters.get(taskId);
        if (set) {
          set.delete(onDone);
          if (set.size === 0) this.waiters.delete(taskId);
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
      };

      const onDone = (task) => {
        const latest = this.getTask(taskId, { refreshResult: true }) || task;
        finish({ task: latest, timedOut: false });
      };

      const onAbort = () => {
        finish({ task: this.getTask(taskId, { refreshResult: true }), timedOut: false, aborted: true });
      };

      let set = this.waiters.get(taskId);
      if (!set) {
        set = new Set();
        this.waiters.set(taskId, set);
      }
      set.add(onDone);

      timer = setTimeout(() => {
        finish({ task: this.getTask(taskId, { refreshResult: true }), timedOut: true });
      }, waitMs);

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  listTasks({ limit = 50 } = {}) {
    const all = Array.from(this.tasks.values()).sort((a, b) => b.createdAt - a.createdAt);
    return limit > 0 ? all.slice(0, limit) : all;
  }

  createTask({
    prompt,
    workerId,
    provider,
    model,
    thinkingLevel,
    worktree,
    branch,
    doneMarker,
    resultFile,
    promptPrefix,
    attachments,
    requireResultFile,
  }) {
    const now = Date.now();
    const taskId = generateTaskId();
    const resolvedWorkerId = (typeof workerId === 'string' && workerId.trim())
      ? workerId.trim()
      : generateWorkerId();

    let worker = this.workers.get(resolvedWorkerId);
    const resolvedProvider = (typeof provider === 'string' && provider.trim())
      ? provider.trim().toLowerCase()
      : (worker && worker.provider ? worker.provider : 'gemini');
    const resolvedModel = model !== undefined
      ? (typeof model === 'string' && model.trim() ? model.trim() : null)
      : (worker && worker.model ? worker.model : null);
    const resolvedThinkingLevel = thinkingLevel !== undefined
      ? (typeof thinkingLevel === 'string' && thinkingLevel.trim() ? thinkingLevel.trim() : null)
      : (worker && worker.thinkingLevel ? worker.thinkingLevel : null);
    const resolvedWorktree = worktree !== undefined
      ? (typeof worktree === 'string' && worktree.trim() ? worktree.trim() : null)
      : (worker ? worker.worktree : null);
    const resolvedBranch = branch !== undefined
      ? (typeof branch === 'string' && branch.trim() ? branch.trim() : null)
      : (worker ? worker.branch : null);

    if (!worker) {
      worker = {
        workerId: resolvedWorkerId,
        provider: resolvedProvider,
        model: resolvedModel,
        thinkingLevel: resolvedThinkingLevel,
        geminiUrl: null,
        worktree: resolvedWorktree,
        branch: resolvedBranch,
        createdAt: now,
        updatedAt: now,
        lastTaskId: taskId,
        taskIds: [taskId],
      };
      this.workers.set(resolvedWorkerId, worker);
    } else {
      if (provider !== undefined) worker.provider = resolvedProvider;
      if (model !== undefined) worker.model = resolvedModel;
      if (thinkingLevel !== undefined) worker.thinkingLevel = resolvedThinkingLevel;
      if (worktree !== undefined) worker.worktree = resolvedWorktree;
      if (branch !== undefined) worker.branch = resolvedBranch;
      worker.lastTaskId = taskId;
      worker.taskIds.push(taskId);
      worker.updatedAt = now;
    }

    const resolvedDoneMarker = doneMarker === undefined ? '<<TASK_DONE>>' : String(doneMarker);
    const resolvedResultFile = (typeof resultFile === 'string' && resultFile.trim())
      ? resultFile.trim()
      : this.defaultResultFile(taskId);

    try {
      fs.mkdirSync(path.dirname(resolvedResultFile), { recursive: true });
    } catch (_) { /* ignore */ }

    const wrappedPrompt = buildWrappedPrompt({
      prompt,
      worktree: resolvedWorktree,
      branch: resolvedBranch,
      resultFile: resolvedResultFile,
      doneMarker: resolvedDoneMarker,
      promptPrefix,
      requireResultFile: requireResultFile === true,
    });

    const task = {
      taskId,
      workerId: resolvedWorkerId,
      provider: resolvedProvider,
      model: resolvedModel,
      activeModel: null,
      thinkingLevel: resolvedThinkingLevel,
      activeThinkingLevel: null,
      status: 'queued',
      prompt,
      wrappedPrompt,
      worktree: resolvedWorktree,
      branch: resolvedBranch,
      attachments: Array.isArray(attachments) ? attachments : [],
      uploadedAttachments: [],
      resultFile: resolvedResultFile,
      doneMarker: resolvedDoneMarker,
      geminiUrl: worker.geminiUrl || null,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      text: null,
      doneMarkerSeen: false,
      resultJson: null,
      autoAllowed: [],
      error: null,
    };

    this.tasks.set(taskId, task);
    this.save();
    return { task, worker };
  }

  markRunning(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    task.status = 'running';
    task.startedAt = Date.now();
    this.save();
    return task;
  }

  markCancelled(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    task.status = 'cancelled';
    task.finishedAt = Date.now();
    this.save();
    this.notifyWaiters(task);
    return task;
  }

  completeTask(taskId, result) {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    const worker = this.workers.get(task.workerId);
    const now = Date.now();

    if (result && result.ok) {
      const data = result.data || {};
      if (isValidHttpUrl(data.url)) {
        task.geminiUrl = data.url;
        if (worker) {
          worker.geminiUrl = data.url;
          worker.updatedAt = now;
        }
      }
      task.text = typeof data.text === 'string'
        ? data.text
        : (data.text != null ? String(data.text) : null);
      task.autoAllowed = Array.isArray(data.autoAllowed) ? data.autoAllowed : [];
      task.uploadedAttachments = Array.isArray(data.uploadedAttachments) ? data.uploadedAttachments : [];
      if (typeof data.activeModel === 'string' && data.activeModel.trim()) {
        task.activeModel = data.activeModel.trim();
      }
      if (typeof data.activeThinkingLevel === 'string' && data.activeThinkingLevel.trim()) {
        task.activeThinkingLevel = data.activeThinkingLevel.trim();
      }
      task.doneMarkerSeen = !!data.doneMarkerSeen;
      task.error = null;
      task.status = 'done';
    } else {
      const err = (result && result.error) || { code: 'EXTENSION_ERROR', message: '扩展返回失败' };
      task.error = err;
      task.status = (err.code === 'DAILY_LIMIT_EXCEEDED' || err.code === 'NO_EDITOR')
        ? 'blocked'
        : 'failed';
      const partialText = err.partialText ?? (err.data && err.data.partialText);
      if (typeof partialText === 'string' && partialText) {
        task.text = partialText;
      }
      const errUrl = err.url ?? (err.data && err.data.url);
      if (isValidHttpUrl(errUrl)) {
        task.geminiUrl = errUrl;
        if (worker) {
          worker.geminiUrl = errUrl;
          worker.updatedAt = now;
        }
      }
      const errMarker = err.doneMarkerSeen ?? (err.data && err.data.doneMarkerSeen);
      if (errMarker !== undefined) {
        task.doneMarkerSeen = !!errMarker;
      }
    }

    const parsedResult = readResultFileBestEffort(task.resultFile);
    if (parsedResult !== null) {
      task.resultJson = parsedResult;
    }

    task.finishedAt = now;
    this.save();
    this.notifyWaiters(task);
    return task;
  }
}
