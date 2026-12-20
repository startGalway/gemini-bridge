// Persistent worker, worktree & async task store for Gemini Bridge relay.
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
export const DEFAULT_MAX_TASKS = 500;

function resolveMaxTasks(explicitMax) {
  if (Number.isFinite(Number(explicitMax)) && Number(explicitMax) > 0) {
    return Math.max(1, Math.floor(Number(explicitMax)));
  }
  const raw = process.env.GB_MAX_TASKS;
  if (raw !== undefined && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(1, Math.floor(parsed));
    }
  }
  return DEFAULT_MAX_TASKS;
}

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

export function normalizeConnectorMention(raw) {
  if (raw == null) return '';
  const s = String(raw).trim();
  if (!s || s === '@') return '';
  return s.startsWith('@') ? s : '@' + s;
}

export function normalizeTaskConnector(raw) {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  const lower = s.toLowerCase();
  if (lower === 'default' || lower === 'auto') return undefined;
  if (lower === 'none') return 'none';
  if (lower === 'builtin') return 'builtin';
  return normalizeConnectorMention(s);
}

export function normalizeDirectoryInput(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (path.isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s)) {
    return s;
  }
  return path.resolve(s);
}

export function buildWrappedPrompt({
  prompt,
  worktree,
  projectDir,
  branch,
  resultFile,
  doneMarker,
  promptPrefix,
  requireResultFile,
  externalCodingContract = false,
  readOnly = false,
}) {
  const prefix = typeof promptPrefix === 'string' ? promptPrefix.trim() : '';

  if (readOnly) {
    const targetWorkspace = worktree || projectDir || null;
    const lines = [];
    if (prefix) lines.push(prefix);
    lines.push('[Worker Execution Contract]');
    lines.push('- MODE: STRICT READ-ONLY (inspection only).');
    if (worktree) {
      lines.push(`- Target worktree: ${worktree}`);
    } else if (projectDir) {
      lines.push(`- Target workspace: ${projectDir}`);
    }
    if (branch) lines.push(`- Target branch: ${branch}`);
    if (prefix) {
      lines.push(`- Use ${prefix} MCP tools ONLY for read-only inspection (list, read, search)${targetWorkspace ? ' in this workspace' : ''}.`);
    } else if (targetWorkspace) {
      lines.push('- Use your connected workspace MCP tools ONLY for read-only inspection (list, read, search) in this workspace.');
    } else {
      lines.push('- ONLY perform read-only inspection (list, read, search).');
    }
    lines.push('- NEVER create, modify, overwrite, or delete any file, and NEVER run mutating commands.');
    lines.push('- Do NOT write any result file to disk. Before finishing, output a fenced ```json summary block immediately before the completion marker:');
    lines.push('  ```json');
    lines.push('  { "status": "done"|"blocked"|"failed", "summary": "...", "filesChanged": [], "testsRun": [], "notes": "..." }');
    lines.push('  ```');
    if (doneMarker) {
      lines.push(`- When inspection is complete, end your final reply with ${doneMarker} on its own line.`);
    }
    lines.push('');
    lines.push(prompt);
    return lines.join('\n');
  }

  if (externalCodingContract) {
    const targetWorkspace = worktree || projectDir || null;
    const lines = [];
    if (prefix) lines.push(prefix);
    lines.push('[Worker Execution Contract]');
    if (worktree) {
      lines.push(`- Target worktree: ${worktree}`);
    } else if (projectDir) {
      lines.push(`- Target workspace: ${projectDir}`);
    }
    if (branch) lines.push(`- Target branch: ${branch}`);
    if (prefix) {
      lines.push(`- Use ${prefix} MCP tools to inspect/edit files and run commands in this workspace.`);
    } else if (targetWorkspace) {
      lines.push('- Use your connected workspace MCP tools to inspect/edit files and run commands in this workspace.');
    }
    lines.push('- Before finishing, output a fenced ```json summary block immediately before the completion marker:');
    lines.push('  ```json');
    lines.push('  { "status": "done"|"blocked"|"failed", "summary": "...", "filesChanged": [...], "testsRun": [...], "notes": "..." }');
    lines.push('  ```');
    if (doneMarker) {
      lines.push(`- When all work and verification are complete, end your final reply with ${doneMarker} on its own line.`);
    }
    lines.push('');
    lines.push(prompt);
    return lines.join('\n');
  }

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

function extractBalancedJsonObject(str, openBraceIdx) {
  if (typeof str !== 'string' || str[openBraceIdx] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBraceIdx; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return { raw: str.slice(openBraceIdx, i + 1), endIdx: i + 1 };
      }
    }
  }
  return null;
}

export function extractInlineResultJson(text, doneMarker = '<<TASK_DONE>>') {
  if (typeof text !== 'string' || !text.trim()) return null;
  const marker = typeof doneMarker === 'string' ? doneMarker.trim() : '';
  const regions = [];
  if (marker) {
    const lastIdx = text.lastIndexOf(marker);
    if (lastIdx > 0) {
      regions.push(text.slice(0, lastIdx));
    }
  }
  regions.push(text);

  // Pass 1 (highest priority): fenced ```json / ``` blocks across regions.
  for (const region of regions) {
    const candidates = [];
    const fenceRe = /(`{3,})(?:json|jsonc)?[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*\1/gi;
    let m;
    while ((m = fenceRe.exec(region)) !== null) {
      if (m[2] && m[2].trim()) candidates.push(m[2].trim());
    }
    const inlineFenceRe = /(`{3,})(?:json|jsonc)?[ \t]*(\{[\s\S]*?\})[ \t]*\1/gi;
    while ((m = inlineFenceRe.exec(region)) !== null) {
      if (m[2] && m[2].trim()) candidates.push(m[2].trim());
    }
    for (let i = candidates.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(candidates[i]);
        if (
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          typeof parsed.status === 'string' &&
          typeof parsed.summary === 'string'
        ) {
          return parsed;
        }
      } catch (_) { /* continue searching earlier blocks */ }
    }
  }

  // Pass 2 (fallback): bare `JSON{...}` / `json\n{...}` (case-insensitive)
  // immediately before doneMarker or at the end of the reply.
  for (const region of regions) {
    const trimmed = region.trimEnd();
    if (!trimmed) continue;
    const barePrefixRe = /(?:^|[^a-zA-Z0-9_])json[ \t\r\n]*(?=\{)/gi;
    const bracePositions = [];
    let bm;
    while ((bm = barePrefixRe.exec(trimmed)) !== null) {
      bracePositions.push(bm.index + bm[0].length);
    }
    for (let i = bracePositions.length - 1; i >= 0; i--) {
      const extracted = extractBalancedJsonObject(trimmed, bracePositions[i]);
      if (!extracted) continue;
      if (trimmed.slice(extracted.endIdx).trim() !== '') continue;
      try {
        const parsed = JSON.parse(extracted.raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch (_) { /* never throw; continue checking earlier candidate */ }
    }
  }
  return null;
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

function isInsideDir(filePath, parentDir) {
  try {
    const rel = path.relative(path.resolve(parentDir), path.resolve(filePath));
    return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  } catch (_) {
    return false;
  }
}

export class TaskStore {
  constructor({ stateDir = STATE_DIR, maxTasks } = {}) {
    this.stateDir = path.resolve(stateDir);
    this.resultsDir = path.join(this.stateDir, 'results');
    this.stateFile = path.join(this.stateDir, 'state.json');
    this.maxTasks = resolveMaxTasks(maxTasks);
    this.workers = new Map();         // workerId -> Worker
    this.tasks = new Map();           // taskId -> Task
    this.worktrees = new Map();       // worktreeId -> ManagedWorktree
    this.waiters = new Map();         // taskId -> Set<resolve>
    this.streamListeners = new Map(); // taskId -> Set<listener>
    this.settings = {};               // persisted relay settings
    this._lastProgressSaveAt = 0;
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

        const worktreesList = Array.isArray(parsed.worktrees)
          ? parsed.worktrees
          : (parsed.worktrees && typeof parsed.worktrees === 'object' ? Object.values(parsed.worktrees) : []);
        for (const wt of worktreesList) {
          if (wt && typeof wt.id === 'string' && wt.id.trim()) {
            const id = wt.id.trim();
            const wtPath = typeof wt.path === 'string' ? wt.path : (typeof wt.worktree === 'string' ? wt.worktree : '');
            if (!wtPath) continue;
            this.worktrees.set(id, {
              id,
              worktreeId: id,
              repo: typeof wt.repo === 'string' ? wt.repo : '',
              baseBranch: typeof wt.baseBranch === 'string' ? wt.baseBranch : 'HEAD',
              branch: typeof wt.branch === 'string' ? wt.branch : '',
              path: wtPath,
              worktree: wtPath,
              workerId: typeof wt.workerId === 'string' ? wt.workerId : null,
              taskId: typeof wt.taskId === 'string' ? wt.taskId : null,
              status: typeof wt.status === 'string' ? wt.status : 'active',
              createdAt: Number(wt.createdAt) || Date.now(),
              updatedAt: Number(wt.updatedAt) || Date.now(),
              mergedAt: wt.mergedAt != null ? Number(wt.mergedAt) : null,
            });
          }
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
              mode: typeof w.mode === 'string' && w.mode.trim() ? w.mode.trim() : null,
              geminiUrl: typeof w.geminiUrl === 'string' ? w.geminiUrl : null,
              worktree: typeof w.worktree === 'string' ? w.worktree : null,
              projectDir: typeof w.projectDir === 'string' && w.projectDir.trim() ? w.projectDir.trim() : null,
              connector: typeof w.connector === 'string' && w.connector.trim() ? w.connector.trim() : null,
              codingTask: typeof w.codingTask === 'boolean' ? w.codingTask : false,
              readOnly: typeof w.readOnly === 'boolean' ? w.readOnly : false,
              branch: typeof w.branch === 'string' ? w.branch : null,
              managedWorktreeId: typeof w.managedWorktreeId === 'string' ? w.managedWorktreeId : null,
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
              fallbackProviders: Array.isArray(t.fallbackProviders) ? t.fallbackProviders.filter((x) => typeof x === 'string') : [],
              failoverHistory: Array.isArray(t.failoverHistory) ? t.failoverHistory : [],
              sessionId: typeof t.sessionId === 'string' ? t.sessionId : null,
              model: typeof t.model === 'string' && t.model.trim() ? t.model.trim() : null,
              activeModel: typeof t.activeModel === 'string' && t.activeModel.trim() ? t.activeModel.trim() : null,
              thinkingLevel: typeof t.thinkingLevel === 'string' && t.thinkingLevel.trim() ? t.thinkingLevel.trim() : null,
              activeThinkingLevel: typeof t.activeThinkingLevel === 'string' && t.activeThinkingLevel.trim() ? t.activeThinkingLevel.trim() : null,
              mode: typeof t.mode === 'string' && t.mode.trim() ? t.mode.trim() : null,
              status: typeof t.status === 'string' ? t.status : 'failed',
              prompt: typeof t.prompt === 'string' ? t.prompt : '',
              wrappedPrompt: typeof t.wrappedPrompt === 'string' ? t.wrappedPrompt : '',
              worktree: typeof t.worktree === 'string' ? t.worktree : null,
              projectDir: typeof t.projectDir === 'string' && t.projectDir.trim() ? t.projectDir.trim() : null,
              connector: typeof t.connector === 'string' && t.connector.trim() ? t.connector.trim() : null,
              connectorMode: typeof t.connectorMode === 'string' && t.connectorMode.trim() ? t.connectorMode.trim() : 'builtin',
              codingTask: typeof t.codingTask === 'boolean' ? t.codingTask : false,
              readOnly: typeof t.readOnly === 'boolean' ? t.readOnly : false,
              branch: typeof t.branch === 'string' ? t.branch : null,
              managedWorktreeId: typeof t.managedWorktreeId === 'string' ? t.managedWorktreeId : null,
              attachments: Array.isArray(t.attachments) ? t.attachments : [],
              uploadedAttachments: Array.isArray(t.uploadedAttachments) ? t.uploadedAttachments : [],
              resultFile: typeof t.resultFile === 'string' ? t.resultFile : this.defaultResultFile(t.taskId),
              doneMarker: typeof t.doneMarker === 'string' ? t.doneMarker : '',
              geminiUrl: typeof t.geminiUrl === 'string' ? t.geminiUrl : null,
              createdAt: Number(t.createdAt) || Date.now(),
              startedAt: t.startedAt != null ? Number(t.startedAt) : null,
              finishedAt: t.finishedAt != null ? Number(t.finishedAt) : null,
              text: typeof t.text === 'string' ? t.text : null,
              thoughtSummary: typeof t.thoughtSummary === 'string' ? t.thoughtSummary : null,
              progress: (t.progress && typeof t.progress === 'object') ? t.progress : null,
              citations: Array.isArray(t.citations) ? t.citations : [],
              artifacts: Array.isArray(t.artifacts) ? t.artifacts : [],
              images: Array.isArray(t.images) ? t.images : [],
              interactiveCard: (t.interactiveCard && typeof t.interactiveCard === 'object') ? t.interactiveCard : null,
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
      if (this.pruneTasks()) dirty = true;
      if (dirty) this.save();
    } catch (_) {
      // Ignore corrupt state file and start fresh in memory
    }
  }

  pruneTasks() {
    const limit = resolveMaxTasks(this.maxTasks);
    if (this.tasks.size <= limit) return false;

    const terminalTasks = [];
    for (const t of this.tasks.values()) {
      if (isTerminalStatus(t.status)) {
        terminalTasks.push(t);
      }
    }
    if (!terminalTasks.length) return false;

    terminalTasks.sort((a, b) => {
      const ta = Number(a.finishedAt) || Number(a.createdAt) || 0;
      const tb = Number(b.finishedAt) || Number(b.createdAt) || 0;
      return ta - tb;
    });

    let pruned = false;
    while (this.tasks.size > limit && terminalTasks.length > 0) {
      const victim = terminalTasks.shift();
      if (!victim) break;
      this.tasks.delete(victim.taskId);
      pruned = true;

      if (victim.workerId) {
        const w = this.workers.get(victim.workerId);
        if (w && Array.isArray(w.taskIds)) {
          w.taskIds = w.taskIds.filter((id) => id !== victim.taskId);
        }
      }

      const defaultFile = this.defaultResultFile(victim.taskId);
      const targetFiles = new Set([defaultFile]);
      if (typeof victim.resultFile === 'string' && isInsideDir(victim.resultFile, this.resultsDir)) {
        targetFiles.add(path.resolve(victim.resultFile));
      }
      for (const fp of targetFiles) {
        try {
          if (fs.existsSync(fp)) fs.unlinkSync(fp);
        } catch (_) { /* ignore */ }
      }
    }
    return pruned;
  }

  save() {
    this.pruneTasks();
    this.ensureDirs();
    const payload = JSON.stringify({
      version: 2,
      updatedAt: Date.now(),
      settings: this.settings,
      worktrees: Array.from(this.worktrees.values()),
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

  // -------------------------------------------------------------------------
  // Managed Worktrees persistence
  // -------------------------------------------------------------------------
  upsertWorktree(record) {
    if (!record || typeof record.id !== 'string' || !record.id.trim()) return null;
    const id = record.id.trim();
    const existing = this.worktrees.get(id) || {};
    const wtPath = record.path || record.worktree || existing.path || '';
    const merged = {
      ...existing,
      ...record,
      id,
      worktreeId: id,
      path: wtPath,
      worktree: wtPath,
      createdAt: Number(record.createdAt || existing.createdAt) || Date.now(),
      updatedAt: Date.now(),
    };
    this.worktrees.set(id, merged);
    this.save();
    return merged;
  }

  getWorktree(idOrAlias) {
    if (typeof idOrAlias !== 'string' || !idOrAlias.trim()) return null;
    const key = idOrAlias.trim();
    if (this.worktrees.has(key)) return this.worktrees.get(key);
    for (const wt of this.worktrees.values()) {
      if (wt.workerId === key || wt.branch === key) return wt;
    }
    return null;
  }

  listWorktrees({ includeDeleted = false } = {}) {
    return Array.from(this.worktrees.values())
      .filter((wt) => includeDeleted || wt.status !== 'deleted')
      .sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
  }

  deleteWorktree(id) {
    if (typeof id !== 'string' || !id.trim()) return false;
    const deleted = this.worktrees.delete(id.trim());
    if (deleted) this.save();
    return deleted;
  }

  // -------------------------------------------------------------------------
  // Workers & Settings
  // -------------------------------------------------------------------------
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

  getBlockingReadOnlyTask(scopePath = null) {
    const normalize = (p) => {
      if (typeof p !== 'string' || !p.trim()) return '';
      let r = path.resolve(p.trim());
      try {
        if (fs.existsSync(r)) r = fs.realpathSync(r);
      } catch (_) { /* keep resolved path */ }
      return process.platform === 'win32' ? r.toLowerCase() : r;
    };
    const overlaps = (a, b) => {
      const na = normalize(a);
      const nb = normalize(b);
      if (!na || !nb) return false;
      const rel1 = path.relative(na, nb);
      if (rel1 === '' || (!rel1.startsWith('..') && !path.isAbsolute(rel1))) return true;
      const rel2 = path.relative(nb, na);
      return rel2 === '' || (!rel2.startsWith('..') && !path.isAbsolute(rel2));
    };

    for (const t of this.tasks.values()) {
      if (!t || t.status !== 'running' || t.readOnly !== true) continue;
      const mode = typeof t.connectorMode === 'string' && t.connectorMode.trim()
        ? t.connectorMode.trim().toLowerCase()
        : 'builtin';
      const taskScope = (typeof t.worktree === 'string' && t.worktree.trim())
        ? t.worktree.trim()
        : ((typeof t.projectDir === 'string' && t.projectDir.trim()) ? t.projectDir.trim() : '');
      if (taskScope) {
        if (scopePath) {
          if (overlaps(scopePath, taskScope)) return t;
        } else if (mode !== 'none') {
          return t;
        }
      } else if (mode !== 'none' && mode !== 'external') {
        return t;
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Tasks, Waiters & Live SSE Stream Subscriptions
  // -------------------------------------------------------------------------
  getTask(taskId, { refreshResult = false } = {}) {
    const task = this.tasks.get(taskId) || null;
    if (!task) return null;
    if (refreshResult) {
      if (task.resultFile) {
        const parsed = readResultFileBestEffort(task.resultFile);
        if (parsed !== null) {
          task.resultJson = parsed;
        }
      }
      if (task.resultJson === null && typeof task.text === 'string' && task.text) {
        const inlineParsed = extractInlineResultJson(task.text, task.doneMarker);
        if (inlineParsed !== null) {
          task.resultJson = inlineParsed;
        }
      }
    }
    return task;
  }

  isTerminalStatus(status) {
    return isTerminalStatus(status);
  }

  subscribeTask(taskId, listener) {
    if (typeof taskId !== 'string' || !taskId || typeof listener !== 'function') {
      return () => {};
    }
    let set = this.streamListeners.get(taskId);
    if (!set) {
      set = new Set();
      this.streamListeners.set(taskId, set);
    }
    set.add(listener);
    return () => {
      const cur = this.streamListeners.get(taskId);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this.streamListeners.delete(taskId);
    };
  }

  notifyStreamListeners(taskId, eventPayload, { terminal = false } = {}) {
    const set = this.streamListeners.get(taskId);
    if (!set || set.size === 0) return;
    const listeners = Array.from(set);
    if (terminal) {
      this.streamListeners.delete(taskId);
    }
    for (const fn of listeners) {
      try {
        fn(eventPayload);
      } catch (_) { /* ignore */ }
    }
  }

  notifyWaiters(task) {
    if (!task || !task.taskId) return;
    const set = this.waiters.get(task.taskId);
    if (set && set.size > 0) {
      this.waiters.delete(task.taskId);
      for (const resolve of set) {
        try {
          resolve(task);
        } catch (_) { /* ignore */ }
      }
    }
    this.notifyStreamListeners(task.taskId, { type: 'done', task }, { terminal: true });
  }

  updateTaskProgress(taskId, rawProgress) {
    const task = this.tasks.get(taskId);
    if (!task || isTerminalStatus(task.status)) return null;
    const src = (rawProgress && typeof rawProgress === 'object') ? rawProgress : {};
    const now = Date.now();
    const prev = (task.progress && typeof task.progress === 'object') ? task.progress : {};

    const partialText = typeof src.partialText === 'string'
      ? src.partialText
      : (prev.partialText || '');
    const thoughtSummary = typeof src.thoughtSummary === 'string' && src.thoughtSummary
      ? src.thoughtSummary
      : (prev.thoughtSummary || '');
    const textLen = typeof src.textLen === 'number' && Number.isFinite(src.textLen)
      ? src.textLen
      : partialText.length;
    const elapsedMs = typeof src.elapsedMs === 'number' && Number.isFinite(src.elapsedMs)
      ? src.elapsedMs
      : (task.startedAt ? Math.max(0, now - task.startedAt) : 0);

    const progress = {
      phase: typeof src.phase === 'string' && src.phase.trim() ? src.phase.trim() : (prev.phase || 'generating'),
      textLen,
      partialText,
      thoughtSummary,
      elapsedMs,
      ...(typeof src.provider === 'string' && src.provider ? { provider: src.provider } : {}),
      updatedAt: now,
    };

    task.progress = progress;
    if (thoughtSummary) {
      task.thoughtSummary = thoughtSummary;
    }

    if (now - this._lastProgressSaveAt >= 1000) {
      this._lastProgressSaveAt = now;
      this.save();
    }

    this.notifyStreamListeners(taskId, { type: 'progress', progress, task }, { terminal: false });
    return progress;
  }

  recordTaskFailover(taskId, entry, nextProvider = null, nextSessionId = null) {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    if (!Array.isArray(task.failoverHistory)) task.failoverHistory = [];
    task.failoverHistory.push({
      ...entry,
      at: entry && entry.at ? entry.at : Date.now(),
    });
    if (typeof nextProvider === 'string' && nextProvider) {
      task.provider = nextProvider;
    }
    if (typeof nextSessionId === 'string' && nextSessionId) {
      task.sessionId = nextSessionId;
    }
    this.save();
    return task;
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
    fallbackProviders,
    model,
    thinkingLevel,
    mode,
    worktree,
    projectDir,
    repo,
    createWorktree,
    connector,
    codingTask,
    readOnly,
    branch,
    managedWorktreeId,
    doneMarker,
    resultFile,
    promptPrefix,
    attachments,
    requireResultFile,
    relaySettings,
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
    const resolvedMode = mode !== undefined
      ? (typeof mode === 'string' && mode.trim() ? mode.trim() : null)
      : (worker && worker.mode ? worker.mode : null);
    const resolvedWorktree = worktree !== undefined
      ? (typeof worktree === 'string' && worktree.trim() ? worktree.trim() : null)
      : (worker ? worker.worktree : null);
    const normalizedProjectDirInput = normalizeDirectoryInput(projectDir);
    const resolvedProjectDir = normalizedProjectDirInput !== undefined
      ? normalizedProjectDirInput
      : (worker && worker.projectDir ? worker.projectDir : null);
    const normalizedConnectorInput = normalizeTaskConnector(connector);
    const resolvedConnector = normalizedConnectorInput !== undefined
      ? normalizedConnectorInput
      : (worker && worker.connector ? worker.connector : null);
    const explicitCodingTask = typeof codingTask === 'boolean' ? codingTask : undefined;
    const workerCodingFlag = explicitCodingTask !== undefined
      ? explicitCodingTask
      : Boolean(worker && worker.codingTask);
    const explicitReadOnly = typeof readOnly === 'boolean' ? readOnly : undefined;
    const resolvedReadOnly = explicitReadOnly !== undefined
      ? explicitReadOnly
      : Boolean(worker && worker.readOnly);
    if (resolvedReadOnly && createWorktree === true) {
      const err = new Error('readOnly: true cannot be combined with createWorktree: true (creating a git worktree writes to .git and disk)');
      err.code = 'READ_ONLY_CONFLICT';
      throw err;
    }
    const resolvedBranch = branch !== undefined
      ? (typeof branch === 'string' && branch.trim() ? branch.trim() : null)
      : (worker ? worker.branch : null);
    const resolvedManagedWtId = managedWorktreeId !== undefined
      ? (typeof managedWorktreeId === 'string' && managedWorktreeId.trim() ? managedWorktreeId.trim() : null)
      : (worker ? worker.managedWorktreeId : null);

    if (!worker) {
      worker = {
        workerId: resolvedWorkerId,
        provider: resolvedProvider,
        model: resolvedModel,
        thinkingLevel: resolvedThinkingLevel,
        mode: resolvedMode,
        geminiUrl: null,
        worktree: resolvedWorktree,
        projectDir: resolvedProjectDir,
        connector: resolvedConnector,
        codingTask: Boolean(explicitCodingTask),
        readOnly: resolvedReadOnly,
        branch: resolvedBranch,
        managedWorktreeId: resolvedManagedWtId,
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
      if (mode !== undefined) worker.mode = resolvedMode;
      if (worktree !== undefined) worker.worktree = resolvedWorktree;
      if (normalizedProjectDirInput !== undefined) worker.projectDir = resolvedProjectDir;
      if (normalizedConnectorInput !== undefined) worker.connector = resolvedConnector;
      if (explicitCodingTask !== undefined) worker.codingTask = explicitCodingTask;
      if (explicitReadOnly !== undefined) worker.readOnly = explicitReadOnly;
      if (branch !== undefined) worker.branch = resolvedBranch;
      if (managedWorktreeId !== undefined) worker.managedWorktreeId = resolvedManagedWtId;
      worker.lastTaskId = taskId;
      worker.taskIds.push(taskId);
      worker.updatedAt = now;
    }

    const isCodingTask = Boolean(
      resolvedWorktree ||
      createWorktree === true ||
      (typeof repo === 'string' && repo.trim()) ||
      resolvedProjectDir ||
      requireResultFile === true ||
      workerCodingFlag === true
    );

    const cfg = (relaySettings && typeof relaySettings === 'object') ? relaySettings : (this.settings || {});
    const cfgMode = (cfg.workspaceMcpMode === 'external' || cfg.workspaceMcpMode === 'none')
      ? cfg.workspaceMcpMode
      : 'builtin';
    const cfgExtConnector = normalizeConnectorMention(cfg.externalConnector || '');
    const cfgDefaultPrefix = typeof cfg.defaultPromptPrefix === 'string' ? cfg.defaultPromptPrefix.trim() : '';
    const cfgPrefixScope = cfg.prefixScope === 'coding' ? 'coding' : 'always';

    let resolvedConnectorMode;
    if (resolvedConnector === 'none') {
      resolvedConnectorMode = 'none';
    } else if (resolvedConnector === 'builtin') {
      resolvedConnectorMode = 'builtin';
    } else if (typeof resolvedConnector === 'string' && resolvedConnector) {
      resolvedConnectorMode = 'external';
    } else {
      resolvedConnectorMode = cfgMode;
    }

    let effectivePromptPrefix;
    if (typeof promptPrefix === 'string') {
      effectivePromptPrefix = promptPrefix.trim();
    } else if (resolvedConnector !== null) {
      if (resolvedConnector === 'none') {
        effectivePromptPrefix = '';
      } else if (resolvedConnector === 'builtin') {
        effectivePromptPrefix = cfgDefaultPrefix;
      } else {
        effectivePromptPrefix = resolvedConnector;
      }
    } else {
      const allowByScope = cfgPrefixScope === 'coding' ? isCodingTask : true;
      if (!allowByScope || cfgMode === 'none') {
        effectivePromptPrefix = '';
      } else if (cfgMode === 'external') {
        effectivePromptPrefix = cfgExtConnector || cfgDefaultPrefix;
      } else {
        effectivePromptPrefix = cfgDefaultPrefix;
      }
    }

    const useExternalCodingContract = Boolean(
      isCodingTask && (
        resolvedConnectorMode === 'external' ||
        (resolvedProjectDir && !resolvedWorktree)
      )
    );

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
      projectDir: resolvedProjectDir,
      branch: resolvedBranch,
      resultFile: resolvedResultFile,
      doneMarker: resolvedDoneMarker,
      promptPrefix: effectivePromptPrefix,
      requireResultFile: requireResultFile === true,
      externalCodingContract: useExternalCodingContract,
      readOnly: resolvedReadOnly,
    });

    const task = {
      taskId,
      workerId: resolvedWorkerId,
      provider: resolvedProvider,
      fallbackProviders: Array.isArray(fallbackProviders) ? fallbackProviders : [],
      failoverHistory: [],
      sessionId: null,
      model: resolvedModel,
      activeModel: null,
      thinkingLevel: resolvedThinkingLevel,
      activeThinkingLevel: null,
      mode: resolvedMode,
      status: 'queued',
      prompt,
      wrappedPrompt,
      worktree: resolvedWorktree,
      projectDir: resolvedProjectDir,
      connector: resolvedConnector,
      connectorMode: resolvedConnectorMode,
      codingTask: isCodingTask,
      readOnly: resolvedReadOnly,
      branch: resolvedBranch,
      managedWorktreeId: resolvedManagedWtId,
      attachments: Array.isArray(attachments) ? attachments : [],
      uploadedAttachments: [],
      resultFile: resolvedResultFile,
      doneMarker: resolvedDoneMarker,
      geminiUrl: worker.geminiUrl || null,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      text: null,
      thoughtSummary: null,
      progress: null,
      citations: [],
      artifacts: [],
      images: [],
      interactiveCard: null,
      doneMarkerSeen: false,
      resultJson: null,
      autoAllowed: [],
      error: null,
    };

    if (resolvedManagedWtId) {
      const wt = this.worktrees.get(resolvedManagedWtId);
      if (wt && !wt.taskId) {
        wt.taskId = taskId;
        wt.updatedAt = now;
      }
    }

    this.tasks.set(taskId, task);
    this.save();
    return { task, worker };
  }

  markRunning(taskId, { sessionId = null, provider = null } = {}) {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    task.status = 'running';
    if (!task.startedAt) task.startedAt = Date.now();
    if (typeof sessionId === 'string' && sessionId) task.sessionId = sessionId;
    if (typeof provider === 'string' && provider) task.provider = provider;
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

  completeTask(taskId, result, extraMeta = {}) {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    const worker = this.workers.get(task.workerId);
    const now = Date.now();

    if (Array.isArray(extraMeta.failoverHistory)) {
      task.failoverHistory = extraMeta.failoverHistory;
    }
    if (typeof extraMeta.provider === 'string' && extraMeta.provider) {
      task.provider = extraMeta.provider;
      if (worker) worker.provider = extraMeta.provider;
    }
    if (typeof extraMeta.sessionId === 'string' && extraMeta.sessionId) {
      task.sessionId = extraMeta.sessionId;
    }

    if (result && result.ok) {
      const data = result.data || {};
      if (typeof data.provider === 'string' && data.provider.trim()) {
        task.provider = data.provider.trim();
        if (worker) worker.provider = task.provider;
      }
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
      if (typeof data.mode === 'string' && data.mode.trim()) {
        task.mode = data.mode.trim();
      }
      if (typeof data.thoughtSummary === 'string' && data.thoughtSummary.trim()) {
        task.thoughtSummary = data.thoughtSummary.trim();
      }
      if (Array.isArray(data.citations)) {
        task.citations = data.citations;
      }
      if (Array.isArray(data.artifacts)) {
        task.artifacts = data.artifacts;
      }
      if (Array.isArray(data.images)) {
        task.images = data.images;
      }
      if (data.interactiveCard && typeof data.interactiveCard === 'object') {
        task.interactiveCard = data.interactiveCard;
      }
      task.doneMarkerSeen = !!data.doneMarkerSeen;
      task.error = null;
      task.status = 'done';
    } else {
      const err = (result && result.error) || { code: 'EXTENSION_ERROR', message: '扩展返回失败' };
      task.error = err;
      task.status = (
        err.code === 'DAILY_LIMIT_EXCEEDED' ||
        err.code === 'NO_EDITOR' ||
        err.code === 'NEEDS_INPUT' ||
        err.code === 'NEEDS_APPROVAL'
      )
        ? 'blocked'
        : 'failed';
      const partialText = err.partialText ?? (err.data && err.data.partialText);
      if (typeof partialText === 'string' && partialText) {
        task.text = partialText;
      }
      const errCard = err.interactiveCard ?? (err.data && err.data.interactiveCard);
      if (errCard && typeof errCard === 'object') {
        task.interactiveCard = errCard;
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

    let parsedResult = readResultFileBestEffort(task.resultFile);
    if (parsedResult === null && typeof task.text === 'string' && task.text) {
      parsedResult = extractInlineResultJson(task.text, task.doneMarker);
    }
    if (parsedResult !== null) {
      task.resultJson = parsedResult;
    }

    task.finishedAt = now;
    this.save();
    this.notifyWaiters(task);
    return task;
  }
}
