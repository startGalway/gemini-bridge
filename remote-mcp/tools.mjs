// Workspace sandbox & 7 zero-dependency coding tools for Gemini Bridge Streamable HTTP MCP (v0.5.0).
// Dynamically locks file/shell access to the active running task's git worktree when present,
// enforces Read-Only safety mode, supports Multi-Project inventory, and records real-time audit logs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_LIST_ENTRIES = 300;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024; // 1MB
const MAX_READ_FILE_BYTES = 10 * 1024 * 1024; // 10MB guard
const MAX_READ_LINES = 800;
const MAX_READ_OUTPUT_BYTES = 64 * 1024; // 64KB
const MAX_CMD_OUTPUT_BYTES = 32 * 1024; // 32KB per stream
const MAX_SYMLINK_HOPS = 20;
const MAX_AUDIT_LINES = 200;
const MAX_DIFF_PREVIEW_CHARS = 1600;
const MAX_DIFF_SOURCE_BYTES = 1024 * 1024; // 1MB guard for before-content diff reads
const GIT_BRANCH_TIMEOUT_MS = 1500;
const MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'run_command']);
const READ_ONLY_ERROR_MESSAGE = 'Workspace MCP 当前处于只读安全模式（Read-Only），写文件与执行命令已禁用';

const BLOCKED_COMMAND_PATTERNS = [
  // rm -rf / or /* or ~ or C:\
  {
    re: /(?:^|&&|\|\||[;&|])\s*rm\s+(?:[^\n]*\s)?(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-r\s+-f|-f\s+-r)\s+(?:\/(?:\*|\s|$|["'])|~(?:\/|\s|$)|[a-z]:[\\/](?:\*|\s|$))/i,
    reason: 'Destructive root/home recursive delete (rm -rf)',
  },
  // rm -rf with target before flags, e.g. rm / -rf
  {
    re: /(?:^|&&|\|\||[;&|])\s*rm\s+(?:\/(?:\*|\s)|~(?:\/|\s))\s*(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*)/i,
    reason: 'Destructive root/home recursive delete (rm -rf)',
  },
  // Windows format drive command (does not block `npm run format`)
  {
    re: /(?:^|&&|\|\||[;&|])\s*format(?:\.com|\.exe)?\s+/i,
    reason: 'Disk format command is blocked',
  },
  // shutdown / reboot / poweroff / halt
  {
    re: /(?:^|&&|\|\||[;&|])\s*(?:shutdown|reboot|poweroff|halt)(?:\.exe)?(?:\s|$)/i,
    reason: 'System power/shutdown command is blocked',
  },
  // Windows del / erase / rd / rmdir targeting root of a drive (e.g. del /s /q c:\)
  {
    re: /(?:^|&&|\|\||[;&|])\s*(?:del|erase|rd|rmdir)(?:\.exe)?\s+[^\n]*[a-z]:\\(?:\*|\s|$|["'])/i,
    reason: 'Destructive root drive delete is blocked',
  },
  // Unix mkfs / raw disk dd / fork bomb
  {
    re: /(?:^|&&|\|\||[;&|])\s*mkfs(?:\.[a-z0-9_-]+)?\s+/i,
    reason: 'Filesystem formatting command (mkfs) is blocked',
  },
  {
    re: /(?:^|&&|\|\||[;&|])\s*dd\s+[^\n]*\bof=\/dev\/(?:sd|nvme|hd|vd|disk)/i,
    reason: 'Raw block device write (dd) is blocked',
  },
  {
    re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: 'Fork bomb is blocked',
  },
];

export function makeToolError(code, message) {
  const err = new Error(message);
  err.toolCode = code;
  err.code = code;
  return err;
}

function toPosixRel(relPath) {
  if (!relPath || relPath === '.') return '.';
  return relPath.split(path.sep).join('/');
}

function clampInt(val, def, min, max) {
  if (val === undefined || val === null || val === '') return def;
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Best-effort read of <stateDir>/state.json.
 */
export function readBridgeStateBestEffort(stateDir) {
  if (!stateDir) return null;
  const stateFile = path.join(stateDir, 'state.json');
  try {
    if (!fs.existsSync(stateFile)) return null;
    const raw = fs.readFileSync(stateFile, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch (_) {
    return null;
  }
}

/**
 * Resolves the configured default workspace root (ignoring active worktree lock).
 */
function resolveDefaultWorkspaceFromState(parsed, fallbackWorkspaceDir) {
  const settingsDir = parsed && parsed.settings && typeof parsed.settings.workspaceDir === 'string'
    ? parsed.settings.workspaceDir.trim()
    : '';
  if (settingsDir) {
    return {
      root: path.resolve(settingsDir),
      source: 'state-settings',
    };
  }

  if (typeof fallbackWorkspaceDir === 'string' && fallbackWorkspaceDir.trim()) {
    return {
      root: path.resolve(fallbackWorkspaceDir.trim()),
      source: 'env',
    };
  }

  return {
    root: process.cwd(),
    source: 'cwd',
  };
}

function normalizePathForCompare(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  let resolved = path.resolve(p.trim());
  try {
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync(resolved);
    }
  } catch (_) { /* keep path.resolve result */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrNestedPath(basePath, candidatePath) {
  if (!basePath || !candidatePath) return false;
  const rel = path.relative(basePath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function pathsOverlap(pathA, pathB) {
  const a = normalizePathForCompare(pathA);
  const b = normalizePathForCompare(pathB);
  if (!a || !b) return false;
  return isSameOrNestedPath(a, b) || isSameOrNestedPath(b, a);
}

function findBlockingReadOnlyTask(parsed, workspaceRoot = null) {
  if (!parsed || !parsed.tasks) return null;
  const tasksList = Array.isArray(parsed.tasks)
    ? parsed.tasks
    : (typeof parsed.tasks === 'object' ? Object.values(parsed.tasks) : []);

  for (const t of tasksList) {
    if (!t || t.status !== 'running' || t.readOnly !== true) continue;
    const connectorMode = typeof t.connectorMode === 'string' && t.connectorMode.trim()
      ? t.connectorMode.trim().toLowerCase()
      : 'builtin';
    const taskScope = (typeof t.worktree === 'string' && t.worktree.trim())
      ? t.worktree.trim()
      : ((typeof t.projectDir === 'string' && t.projectDir.trim()) ? t.projectDir.trim() : '');
    if (taskScope) {
      if (workspaceRoot) {
        if (pathsOverlap(workspaceRoot, taskScope)) return t;
      } else if (connectorMode !== 'none') {
        return t;
      }
    } else if (connectorMode !== 'none' && connectorMode !== 'external') {
      return t;
    }
  }
  return null;
}

/**
 * Resolves effective Read-Only mode and optional blocking running task from
 * forceReadOnly / GB_REMOTE_READONLY / settings.remoteMcpReadOnly / active running readOnly tasks.
 */
export function resolveReadOnlyState({
  stateDir,
  forceReadOnly = false,
  workspaceRoot = null,
  includeActiveTasks = true,
} = {}) {
  if (forceReadOnly || process.env.GB_REMOTE_READONLY === '1') {
    return { readOnly: true, globalReadOnly: true, blockingTaskId: null };
  }
  const parsed = readBridgeStateBestEffort(stateDir);
  if (parsed && parsed.settings && parsed.settings.remoteMcpReadOnly === true) {
    return { readOnly: true, globalReadOnly: true, blockingTaskId: null };
  }
  if (includeActiveTasks) {
    const blockingTask = findBlockingReadOnlyTask(parsed, workspaceRoot);
    if (blockingTask) {
      return {
        readOnly: true,
        globalReadOnly: false,
        blockingTaskId: typeof blockingTask.taskId === 'string' ? blockingTask.taskId : null,
      };
    }
  }
  return { readOnly: false, globalReadOnly: false, blockingTaskId: null };
}

/**
 * Reads Read-Only safety mode from <stateDir>/state.json settings.remoteMcpReadOnly,
 * process.env.GB_REMOTE_READONLY === '1', or any running task with readOnly: true
 * covering workspaceRoot (or any scope if workspaceRoot is omitted).
 */
export function resolveReadOnlyMode({
  stateDir,
  forceReadOnly = false,
  workspaceRoot = null,
  includeActiveTasks = true,
} = {}) {
  return resolveReadOnlyState({ stateDir, forceReadOnly, workspaceRoot, includeActiveTasks }).readOnly;
}

/**
 * Reads registered workspaceProjects from <stateDir>/state.json.
 */
export function readWorkspaceProjects(stateDir) {
  const parsed = readBridgeStateBestEffort(stateDir);
  const raw = parsed && parsed.settings && Array.isArray(parsed.settings.workspaceProjects)
    ? parsed.settings.workspaceProjects
    : [];
  const projects = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
    if (!name || !rawPath || seen.has(name)) continue;
    seen.add(name);
    projects.push({ name, path: path.resolve(rawPath) });
  }
  return projects;
}

/**
 * Best-effort async lookup of current Git branch for a directory (1.5s timeout).
 */
export function getGitBranchBestEffort(dirPath) {
  return new Promise((resolve) => {
    try {
      execFile(
        'git',
        ['-C', dirPath, 'rev-parse', '--abbrev-ref', 'HEAD'],
        { timeout: GIT_BRANCH_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          const branch = String(stdout || '').trim();
          resolve(branch || null);
        }
      );
    } catch (_) {
      resolve(null);
    }
  });
}

/**
 * Resolves the active workspace root before every tool call:
 * 1. If <stateDir>/state.json has a task with status === 'running' and non-empty worktree, lock to that worktree.
 * 2. Otherwise use state.settings.workspaceDir if set (allows live switching via /config or /projects/:name/activate).
 * 3. Otherwise use fallbackWorkspaceDir (GB_WORKSPACE_DIR / option) if set.
 * 4. Otherwise fallback to process.cwd().
 */
export function resolveActiveWorkspace({ stateDir, fallbackWorkspaceDir } = {}) {
  const parsed = readBridgeStateBestEffort(stateDir);
  const defaultWs = resolveDefaultWorkspaceFromState(parsed, fallbackWorkspaceDir);

  if (parsed && parsed.tasks) {
    const tasksList = Array.isArray(parsed.tasks)
      ? parsed.tasks
      : (typeof parsed.tasks === 'object' ? Object.values(parsed.tasks) : []);

    const runningWithWorktree = tasksList
      .filter((t) => t && t.status === 'running' && typeof t.worktree === 'string' && t.worktree.trim())
      .sort((a, b) => ((Number(b.startedAt) || Number(b.createdAt) || 0) - (Number(a.startedAt) || Number(a.createdAt) || 0)));

    if (runningWithWorktree.length > 0) {
      const active = runningWithWorktree[0];
      const worktreeRoot = path.resolve(active.worktree.trim());
      return {
        root: worktreeRoot,
        defaultWorkspace: defaultWs.root,
        activeWorktree: worktreeRoot,
        lockedByTaskId: typeof active.taskId === 'string' ? active.taskId : null,
        source: 'active-task-worktree',
      };
    }
  }

  return {
    root: defaultWs.root,
    defaultWorkspace: defaultWs.root,
    activeWorktree: null,
    lockedByTaskId: null,
    source: defaultWs.source,
  };
}

/**
 * Resolves workspace root for a specific tool call, applying optional `project` selector
 * ONLY when no active task worktree lock is in effect.
 */
function resolveWorkspaceForToolCall({ stateDir, fallbackWorkspaceDir, project } = {}) {
  const base = resolveActiveWorkspace({ stateDir, fallbackWorkspaceDir });

  // Active task worktree lock ALWAYS takes highest security priority.
  if (base.activeWorktree) {
    return {
      ...base,
      projectName: null,
    };
  }

  if (project !== undefined && project !== null && project !== '') {
    if (typeof project !== 'string') {
      throw makeToolError('INVALID_ARGS', 'project must be a string');
    }
    const requested = project.trim();
    if (requested) {
      const projects = readWorkspaceProjects(stateDir);
      const found = projects.find((p) => p.name === requested);
      if (!found) {
        throw makeToolError('PROJECT_NOT_FOUND', `Project not found: ${requested}`);
      }
      return {
        ...base,
        root: path.resolve(found.path),
        source: 'project',
        projectName: found.name,
      };
    }
  }

  return {
    ...base,
    projectName: null,
  };
}

function splitDiffLines(text) {
  if (text === null || text === undefined || text === '') return [];
  const normalized = String(text).replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function capDiffPreview(text, maxChars = MAX_DIFF_PREVIEW_CHARS) {
  if (typeof text !== 'string') return null;
  if (text.length <= maxChars) return text;
  const suffix = '\n... [diff truncated]';
  const keep = Math.max(0, maxChars - suffix.length);
  return text.slice(0, keep) + suffix;
}

/**
 * Computes a compact unified-style diff preview capped at 1600 characters.
 */
export function computeDiffPreview(relPath, beforeContent, afterContent, maxChars = MAX_DIFF_PREVIEW_CHARS) {
  const label = relPath || 'file';
  const afterLines = splitDiffLines(afterContent);

  if (beforeContent === null || beforeContent === undefined) {
    const out = [
      '--- /dev/null',
      `+++ ${label}`,
      `@@ -0,0 +1,${afterLines.length} @@`,
    ];
    for (const line of afterLines) {
      out.push(`+${line}`);
      if (out.join('\n').length > maxChars) break;
    }
    return capDiffPreview(out.join('\n'), maxChars);
  }

  if (beforeContent === afterContent) {
    return capDiffPreview(`--- ${label}\n+++ ${label}\n (no changes)`, maxChars);
  }

  const oldLines = splitDiffLines(beforeContent);
  const newLines = afterLines;

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < (oldLines.length - prefix) &&
    suffix < (newLines.length - prefix) &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  const ctxCount = 2;
  const ctxBeforeStart = Math.max(0, prefix - ctxCount);
  const ctxBefore = oldLines.slice(ctxBeforeStart, prefix);
  const ctxAfterEnd = Math.min(oldLines.length, oldLines.length - suffix + ctxCount);
  const ctxAfter = oldLines.slice(oldLines.length - suffix, ctxAfterEnd);

  const oldStart = ctxBeforeStart + 1;
  const newStart = ctxBeforeStart + 1;
  const oldSpan = ctxBefore.length + oldMid.length + ctxAfter.length;
  const newSpan = ctxBefore.length + newMid.length + ctxAfter.length;

  const out = [
    `--- ${label}`,
    `+++ ${label}`,
    `@@ -${oldStart},${oldSpan} +${newStart},${newSpan} @@`,
  ];

  for (const l of ctxBefore) out.push(` ${l}`);

  // Use LCS for clean line-by-line hunks when middle region is moderate; fallback for very large blocks.
  if (oldMid.length * newMid.length <= 40000) {
    const m = oldMid.length;
    const n = newMid.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      const row = dp[i];
      const nextRow = dp[i + 1];
      for (let j = n - 1; j >= 0; j--) {
        if (oldMid[i] === newMid[j]) {
          row[j] = nextRow[j + 1] + 1;
        } else {
          row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldMid[i] === newMid[j]) {
        out.push(` ${oldMid[i]}`);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        out.push(`-${oldMid[i]}`);
        i++;
      } else {
        out.push(`+${newMid[j]}`);
        j++;
      }
      if (out.join('\n').length > maxChars) break;
    }
    while (i < m && out.join('\n').length <= maxChars) {
      out.push(`-${oldMid[i++]}`);
    }
    while (j < n && out.join('\n').length <= maxChars) {
      out.push(`+${newMid[j++]}`);
    }
  } else {
    for (const l of oldMid) {
      out.push(`-${l}`);
      if (out.join('\n').length > maxChars) break;
    }
    for (const l of newMid) {
      out.push(`+${l}`);
      if (out.join('\n').length > maxChars) break;
    }
  }

  for (const l of ctxAfter) {
    if (out.join('\n').length > maxChars) break;
    out.push(` ${l}`);
  }

  return capDiffPreview(out.join('\n'), maxChars);
}

function truncStr(val, maxLen) {
  const s = String(val ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 3)) + '...';
}

export function summarizeToolArgs(toolName, args = {}) {
  const a = (args && typeof args === 'object') ? args : {};
  const projSuffix = (typeof a.project === 'string' && a.project.trim()) ? ` [project=${a.project.trim()}]` : '';
  let summary = '';
  switch (toolName) {
    case 'list_dir':
      summary = `path="${truncStr(a.path || '.', 120)}" depth=${a.depth ?? 2}`;
      break;
    case 'search_files':
      summary = `pattern="${truncStr(a.pattern || '', 80)}" path="${truncStr(a.path || '.', 80)}"`;
      break;
    case 'read_file': {
      const range = (a.startLine !== undefined || a.endLine !== undefined)
        ? ` lines=${a.startLine ?? 1}..${a.endLine ?? 'end'}`
        : '';
      summary = `path="${truncStr(a.path || '', 140)}"${range}`;
      break;
    }
    case 'write_file': {
      const bytes = typeof a.content === 'string' ? Buffer.byteLength(a.content, 'utf8') : 0;
      summary = `path="${truncStr(a.path || '', 140)}" (${bytes} bytes)`;
      break;
    }
    case 'edit_file':
      summary = `path="${truncStr(a.path || '', 100)}" target="${truncStr(a.target || '', 70)}"`;
      break;
    case 'run_command': {
      const cwdPart = a.cwd ? ` cwd="${truncStr(a.cwd, 60)}"` : '';
      summary = `cmd="${truncStr(a.command || '', 140)}"${cwdPart}`;
      break;
    }
    case 'list_projects':
      summary = '{}';
      break;
    default:
      try {
        summary = truncStr(JSON.stringify(a), 180);
      } catch (_) {
        summary = '{}';
      }
      break;
  }
  return truncStr(summary + projSuffix, 240);
}

/**
 * Appends a single audit JSON line to <stateDir>/mcp-audit.jsonl, keeping
 * the file cleanly capped to the last 200 lines. Best-effort (never throws).
 */
export function appendAuditEntry(stateDir, entry) {
  if (!stateDir || !entry || typeof entry !== 'object') return;
  const dir = path.resolve(stateDir);
  const auditFile = path.join(dir, 'mcp-audit.jsonl');
  try {
    fs.mkdirSync(dir, { recursive: true });
    let lines = [];
    if (fs.existsSync(auditFile)) {
      const existing = fs.readFileSync(auditFile, 'utf8');
      if (existing) {
        lines = existing.split(/\r?\n/).filter((l) => l.trim().length > 0);
      }
    }
    lines.push(JSON.stringify(entry));
    if (lines.length > MAX_AUDIT_LINES) {
      lines = lines.slice(lines.length - MAX_AUDIT_LINES);
    }
    const payload = lines.join('\n') + '\n';
    const tmpFile = `${auditFile}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpFile, payload, 'utf8');
      fs.renameSync(tmpFile, auditFile);
    } catch (_) {
      fs.writeFileSync(auditFile, payload, 'utf8');
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch (__) { /* ignore */ }
    }
  } catch (_) {
    // Best-effort audit logging: never fail tool execution
  }
}

/**
 * Resolves a path including dangling symlinks and non-existent trailing segments,
 * using fs.realpathSync on the nearest existing ancestor so symlinks cannot escape.
 */
function resolveCanonicalPath(targetPath, hops = 0) {
  if (hops > MAX_SYMLINK_HOPS) {
    throw makeToolError('PATH_OUTSIDE_WORKSPACE', 'Too many symbolic link levels');
  }

  let probe = path.resolve(targetPath);
  const suffixParts = [];

  while (true) {
    try {
      const realAncestor = fs.realpathSync(probe);
      return suffixParts.length
        ? path.join(realAncestor, ...suffixParts.reverse())
        : realAncestor;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        // Guard against dangling symlinks whose target points outside the workspace.
        try {
          const lst = fs.lstatSync(probe);
          if (lst.isSymbolicLink()) {
            const linkTarget = fs.readlinkSync(probe);
            const resolvedLink = path.resolve(path.dirname(probe), linkTarget);
            const nextTarget = suffixParts.length
              ? path.join(resolvedLink, ...suffixParts.reverse())
              : resolvedLink;
            return resolveCanonicalPath(nextTarget, hops + 1);
          }
        } catch (_) {
          // probe truly does not exist; walk up to parent
        }

        const parent = path.dirname(probe);
        if (parent === probe) {
          throw makeToolError('PATH_OUTSIDE_WORKSPACE', `Path root does not exist: ${targetPath}`);
        }
        suffixParts.push(path.basename(probe));
        probe = parent;
        continue;
      }
      throw makeToolError('PATH_OUTSIDE_WORKSPACE', `Cannot resolve path safely: ${err.code || err.message}`);
    }
  }
}

function isPathInsideRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  if (!rel) return true;
  if (path.isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../')) return false;
  return true;
}

/**
 * Resolves relOrAbsPath against rootDir and guarantees it cannot escape rootDir
 * (including via `..`, drive switch, or symlinks / dangling symlinks).
 * Rejects any escape with Error(code = 'PATH_OUTSIDE_WORKSPACE').
 */
export function resolveSafePath(rootDir, relOrAbsPath = '.') {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw makeToolError('PATH_OUTSIDE_WORKSPACE', 'Workspace root is not configured');
  }

  let rootReal;
  try {
    rootReal = fs.realpathSync(path.resolve(rootDir));
  } catch (_) {
    rootReal = resolveCanonicalPath(path.resolve(rootDir));
  }

  if (relOrAbsPath === undefined || relOrAbsPath === null || relOrAbsPath === '' || relOrAbsPath === '.') {
    return { realPath: rootReal, relativePath: '.', rootReal };
  }

  if (typeof relOrAbsPath !== 'string') {
    throw makeToolError('INVALID_ARGS', 'path must be a string');
  }

  if (relOrAbsPath.includes('\0')) {
    throw makeToolError('PATH_OUTSIDE_WORKSPACE', 'Path contains NUL byte');
  }

  const trimmed = relOrAbsPath.trim();
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(rootReal, trimmed);

  const targetReal = resolveCanonicalPath(candidate);

  if (!isPathInsideRoot(rootReal, targetReal)) {
    throw makeToolError(
      'PATH_OUTSIDE_WORKSPACE',
      `Access denied: "${relOrAbsPath}" resolves outside workspace root "${rootReal}"`
    );
  }

  const rel = path.relative(rootReal, targetReal);
  return {
    realPath: targetReal,
    relativePath: toPosixRel(rel),
    rootReal,
  };
}

function isBinaryBuffer(buf) {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function checkCommandBlocked(command) {
  for (const { re, reason } of BLOCKED_COMMAND_PATTERNS) {
    if (re.test(command)) return reason;
  }
  return null;
}

export function toolListDir(rootDir, args = {}) {
  const depth = clampInt(args.depth, 2, 1, 4);
  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path || '.');

  let st;
  try {
    st = fs.statSync(realPath);
  } catch (err) {
    throw makeToolError('NOT_FOUND', `Directory not found: ${relativePath}`);
  }
  if (!st.isDirectory()) {
    throw makeToolError('NOT_A_DIRECTORY', `Not a directory: ${relativePath}`);
  }

  const entries = [];
  let truncated = false;
  const visitedDirs = new Set([realPath]);

  function walk(dirPath, currentDepth) {
    if (currentDepth > depth || truncated) return;
    let dirents;
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (_) {
      return;
    }

    dirents.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const d of dirents) {
      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        return;
      }

      if (SKIP_DIRS.has(d.name)) continue;

      const full = path.join(dirPath, d.name);
      let entryReal = full;
      let isDir = d.isDirectory();
      let isFile = d.isFile();
      let size;

      if (d.isSymbolicLink()) {
        try {
          entryReal = fs.realpathSync(full);
          if (!isPathInsideRoot(rootReal, entryReal)) continue;
          const lst = fs.statSync(entryReal);
          isDir = lst.isDirectory();
          isFile = lst.isFile();
          if (isFile) size = lst.size;
        } catch (_) {
          continue;
        }
      } else if (isFile) {
        try {
          size = fs.statSync(full).size;
        } catch (_) {
          size = undefined;
        }
      }

      const rel = toPosixRel(path.relative(rootReal, full));
      if (isDir) {
        entries.push({ path: rel, type: 'dir' });
        if (currentDepth < depth && !visitedDirs.has(entryReal)) {
          visitedDirs.add(entryReal);
          walk(entryReal, currentDepth + 1);
        }
      } else if (isFile) {
        entries.push(size !== undefined ? { path: rel, type: 'file', size } : { path: rel, type: 'file' });
      }
    }
  }

  walk(realPath, 1);

  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    depth,
    count: entries.length,
    truncated,
    entries,
  };
}

export function toolSearchFiles(rootDir, args = {}) {
  const pattern = typeof args.pattern === 'string' ? args.pattern : '';
  if (!pattern) {
    throw makeToolError('INVALID_ARGS', 'pattern is required and must be a non-empty string');
  }
  if (pattern.length > 500) {
    throw makeToolError('INVALID_ARGS', 'pattern exceeds maximum length of 500 characters');
  }

  const maxResults = clampInt(args.maxResults, 50, 1, 200);
  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path || '.');

  let st;
  try {
    st = fs.statSync(realPath);
  } catch (_) {
    throw makeToolError('NOT_FOUND', `Path not found: ${relativePath}`);
  }

  let matcher;
  let mode = 'regex';
  try {
    const re = new RegExp(pattern);
    matcher = (line) => re.test(line);
  } catch (_) {
    mode = 'substring';
    matcher = (line) => line.includes(pattern);
  }

  const matches = [];
  let truncated = false;
  let filesScanned = 0;
  const visitedDirs = new Set();

  function scanFile(filePath) {
    if (truncated) return;
    let fst;
    try {
      fst = fs.statSync(filePath);
    } catch (_) {
      return;
    }
    if (!fst.isFile() || fst.size > MAX_SEARCH_FILE_BYTES) return;

    let buf;
    try {
      buf = fs.readFileSync(filePath);
    } catch (_) {
      return;
    }
    if (isBinaryBuffer(buf)) return;

    filesScanned++;
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    const rel = toPosixRel(path.relative(rootReal, filePath));

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (matcher(line)) {
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
        matches.push({
          path: rel,
          line: i + 1,
          text: line.length > 400 ? line.slice(0, 400) + '...' : line,
        });
      }
    }
  }

  function walkDir(dirPath) {
    if (truncated) return;
    if (visitedDirs.has(dirPath)) return;
    visitedDirs.add(dirPath);

    let dirents;
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (_) {
      return;
    }

    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const d of dirents) {
      if (truncated) return;
      if (SKIP_DIRS.has(d.name)) continue;

      const full = path.join(dirPath, d.name);
      if (d.isSymbolicLink()) {
        try {
          const target = fs.realpathSync(full);
          if (!isPathInsideRoot(rootReal, target)) continue;
          const tst = fs.statSync(target);
          if (tst.isDirectory()) walkDir(target);
          else if (tst.isFile()) scanFile(target);
        } catch (_) {
          continue;
        }
      } else if (d.isDirectory()) {
        walkDir(full);
      } else if (d.isFile()) {
        scanFile(full);
      }
    }
  }

  if (st.isFile()) {
    scanFile(realPath);
  } else if (st.isDirectory()) {
    walkDir(realPath);
  } else {
    throw makeToolError('INVALID_ARGS', `Unsupported file type: ${relativePath}`);
  }

  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    pattern,
    mode,
    filesScanned,
    count: matches.length,
    truncated,
    matches,
  };
}

export function toolReadFile(rootDir, args = {}) {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw makeToolError('INVALID_ARGS', 'path is required');
  }

  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path);

  let st;
  try {
    st = fs.statSync(realPath);
  } catch (_) {
    throw makeToolError('FILE_NOT_FOUND', `File not found: ${relativePath}`);
  }
  if (!st.isFile()) {
    throw makeToolError('NOT_A_FILE', `Path is not a file: ${relativePath}`);
  }
  if (st.size > MAX_READ_FILE_BYTES) {
    throw makeToolError('FILE_TOO_LARGE', `File exceeds 10MB read limit: ${relativePath} (${st.size} bytes)`);
  }

  const buf = fs.readFileSync(realPath);
  if (isBinaryBuffer(buf)) {
    throw makeToolError('BINARY_FILE', `File appears to be binary: ${relativePath}`);
  }

  const text = buf.toString('utf8');
  const allLines = text === '' ? [] : text.split(/\r?\n/);
  const totalLines = allLines.length;

  const startLine = clampInt(args.startLine, 1, 1, Math.max(1, totalLines));
  const requestedEnd = args.endLine !== undefined && args.endLine !== null
    ? clampInt(args.endLine, totalLines, startLine, Math.max(startLine, totalLines))
    : totalLines;
  const maxEnd = Math.min(totalLines, requestedEnd, startLine + MAX_READ_LINES - 1);

  const outLines = [];
  let bytesUsed = 0;
  let truncatedByBytes = false;
  let actualEnd = startLine - 1;

  for (let ln = startLine; ln <= maxEnd; ln++) {
    const formatted = `${ln}: ${allLines[ln - 1]}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + (outLines.length > 0 ? 1 : 0);
    if (bytesUsed + lineBytes > MAX_READ_OUTPUT_BYTES) {
      truncatedByBytes = true;
      break;
    }
    outLines.push(formatted);
    bytesUsed += lineBytes;
    actualEnd = ln;
  }

  const truncated = truncatedByBytes || maxEnd < requestedEnd;

  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    startLine: totalLines === 0 ? 0 : startLine,
    endLine: totalLines === 0 ? 0 : actualEnd,
    totalLines,
    truncated,
    content: outLines.join('\n'),
  };
}

export function toolWriteFile(rootDir, args = {}, ctx = null) {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw makeToolError('INVALID_ARGS', 'path is required');
  }
  if (typeof args.content !== 'string') {
    throw makeToolError('INVALID_ARGS', 'content must be a string');
  }

  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path);

  // Capture previous UTF-8 content (best-effort) for audit diffPreview
  let beforeContent = null;
  try {
    const prevStat = fs.statSync(realPath);
    if (prevStat.isFile() && prevStat.size <= MAX_DIFF_SOURCE_BYTES) {
      const prevBuf = fs.readFileSync(realPath);
      if (!isBinaryBuffer(prevBuf)) {
        beforeContent = prevBuf.toString('utf8');
      }
    }
  } catch (_) {
    beforeContent = null;
  }

  const parentDir = path.dirname(realPath);
  fs.mkdirSync(parentDir, { recursive: true });

  // Re-verify after creating parent directories
  const verified = resolveSafePath(rootReal, realPath);
  fs.writeFileSync(verified.realPath, args.content, 'utf8');

  if (ctx && typeof ctx.setDiffPreview === 'function') {
    ctx.setDiffPreview(computeDiffPreview(relativePath, beforeContent, args.content));
  }

  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    bytesWritten: Buffer.byteLength(args.content, 'utf8'),
  };
}

export function toolEditFile(rootDir, args = {}, ctx = null) {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw makeToolError('INVALID_ARGS', 'path is required');
  }
  if (typeof args.target !== 'string' || args.target.length === 0) {
    throw makeToolError('INVALID_ARGS', 'target must be a non-empty string');
  }
  if (typeof args.replacement !== 'string') {
    throw makeToolError('INVALID_ARGS', 'replacement must be a string');
  }

  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path);

  let st;
  try {
    st = fs.statSync(realPath);
  } catch (_) {
    throw makeToolError('FILE_NOT_FOUND', `File not found: ${relativePath}`);
  }
  if (!st.isFile()) {
    throw makeToolError('NOT_A_FILE', `Path is not a file: ${relativePath}`);
  }

  const content = fs.readFileSync(realPath, 'utf8');
  const parts = content.split(args.target);
  const matchCount = parts.length - 1;

  if (matchCount === 0) {
    throw makeToolError('TARGET_NOT_FOUND', `Target text not found in ${relativePath}`);
  }

  const updated = parts.join(args.replacement);
  fs.writeFileSync(realPath, updated, 'utf8');

  if (ctx && typeof ctx.setDiffPreview === 'function') {
    ctx.setDiffPreview(computeDiffPreview(relativePath, content, updated));
  }

  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    matchCount,
    replaced: matchCount,
  };
}

export function toolRunCommand(rootDir, args = {}) {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command) {
    throw makeToolError('INVALID_ARGS', 'command is required and must be a non-empty string');
  }

  const blockedReason = checkCommandBlocked(command);
  if (blockedReason) {
    throw makeToolError('COMMAND_BLOCKED', `Command blocked by safety policy: ${blockedReason}`);
  }

  const { realPath: cwdReal, relativePath: cwdRel, rootReal } = resolveSafePath(rootDir, args.cwd || '.');
  let st;
  try {
    st = fs.statSync(cwdReal);
  } catch (_) {
    throw makeToolError('NOT_FOUND', `Working directory not found: ${cwdRel}`);
  }
  if (!st.isDirectory()) {
    throw makeToolError('NOT_A_DIRECTORY', `Working directory is not a directory: ${cwdRel}`);
  }

  const timeoutMs = clampInt(args.timeoutMs, 30000, 1000, 120000);

  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env.ComSpec || 'cmd.exe') : 'sh';
    const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-c', command];

    let child;
    try {
      child = spawn(shell, shellArgs, {
        cwd: cwdReal,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(makeToolError('SPAWN_FAILED', `Failed to spawn command: ${err.message}`));
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const appendBounded = (chunk, list, currentBytes) => {
      if (currentBytes >= MAX_CMD_OUTPUT_BYTES) {
        return { bytes: currentBytes, truncated: true };
      }
      const remaining = MAX_CMD_OUTPUT_BYTES - currentBytes;
      if (chunk.length <= remaining) {
        list.push(chunk);
        return { bytes: currentBytes + chunk.length, truncated: false };
      }
      list.push(chunk.subarray(0, remaining));
      return { bytes: MAX_CMD_OUTPUT_BYTES, truncated: true };
    };

    child.stdout.on('data', (chunk) => {
      const r = appendBounded(chunk, stdoutChunks, stdoutBytes);
      stdoutBytes = r.bytes;
      if (r.truncated) stdoutTruncated = true;
    });

    child.stderr.on('data', (chunk) => {
      const r = appendBounded(chunk, stderrChunks, stderrBytes);
      stderrBytes = r.bytes;
      if (r.truncated) stderrTruncated = true;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (isWin && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          child.kill('SIGTERM');
          setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
          }, 1500).unref();
        }
      } catch (_) { /* ignore */ }
    }, timeoutMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(makeToolError('SPAWN_FAILED', `Command execution error: ${err.message}`));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      let stdout = Buffer.concat(stdoutChunks).toString('utf8');
      let stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (stdoutTruncated) stdout += '\n...[stdout truncated at 32KB]';
      if (stderrTruncated) stderr += '\n...[stderr truncated at 32KB]';

      resolve({
        ok: true,
        workspaceRoot: rootReal,
        cwd: cwdReal,
        exitCode: typeof code === 'number' ? code : (timedOut ? -1 : 1),
        signal: signal || null,
        timedOut,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
      });
    });
  });
}

export async function toolListProjects(_rootDir, _args = {}, ctx = {}) {
  const stateDir = ctx && ctx.stateDir;
  const fallbackWorkspaceDir = ctx && ctx.fallbackWorkspaceDir;
  const ws = resolveActiveWorkspace({ stateDir, fallbackWorkspaceDir });
  const readOnly = resolveReadOnlyMode({
    stateDir,
    forceReadOnly: Boolean(ctx && ctx.forceReadOnly),
    workspaceRoot: ws.root,
  });
  const rawProjects = readWorkspaceProjects(stateDir);

  const projects = await Promise.all(
    rawProjects.map(async (p) => {
      let exists = false;
      try {
        exists = fs.existsSync(p.path) && fs.statSync(p.path).isDirectory();
      } catch (_) {
        exists = false;
      }
      const gitBranch = exists ? await getGitBranchBestEffort(p.path) : null;
      return {
        name: p.name,
        path: p.path,
        exists,
        gitBranch,
      };
    })
  );

  return {
    ok: true,
    activeWorktree: ws.activeWorktree,
    defaultWorkspace: ws.defaultWorkspace || ws.root,
    readOnly,
    projects,
  };
}

export const WORKSPACE_TOOLS = [
  {
    name: 'list_dir',
    description:
      'List files and directories inside the sandboxed workspace (or active task worktree). Skips .git and node_modules, caps at 300 entries.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative or workspace-contained directory path (default ".").',
        },
        depth: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Maximum recursion depth (default 2, max 4).',
        },
        project: {
          type: 'string',
          description: 'Optional registered project name from list_projects (ignored when an active task worktree lock is active).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_files',
    description:
      'Search UTF-8 text files inside the workspace using a regex or literal substring pattern. Skips binary files, files >1MB, .git, and node_modules.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          minLength: 1,
          description: 'Regular expression (or literal substring fallback) to search for.',
        },
        path: {
          type: 'string',
          description: 'Optional relative directory or file path to search within (default ".").',
        },
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum number of matching lines to return (default 50, max 200).',
        },
        project: {
          type: 'string',
          description: 'Optional registered project name from list_projects (ignored when an active task worktree lock is active).',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    description:
      'Read lines from a UTF-8 text file inside the workspace (1-based inclusive line numbers, capped at 800 lines or 64KB).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'File path inside the workspace.',
        },
        startLine: {
          type: 'integer',
          minimum: 1,
          description: '1-based start line number (default 1).',
        },
        endLine: {
          type: 'integer',
          minimum: 1,
          description: '1-based inclusive end line number.',
        },
        project: {
          type: 'string',
          description: 'Optional registered project name from list_projects (ignored when an active task worktree lock is active).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description:
      'Create or overwrite a UTF-8 file inside the workspace (automatically creates parent directories). Disabled in Read-Only mode.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'File path inside the workspace.',
        },
        content: {
          type: 'string',
          description: 'Full UTF-8 file content to write.',
        },
        project: {
          type: 'string',
          description: 'Optional registered project name from list_projects (ignored when an active task worktree lock is active).',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description:
      'Perform an exact string replacement in a UTF-8 file inside the workspace. Errors if target is not found; returns match count. Disabled in Read-Only mode.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'File path inside the workspace.',
        },
        target: {
          type: 'string',
          minLength: 1,
          description: 'Exact existing text to replace.',
        },
        replacement: {
          type: 'string',
          description: 'Replacement text.',
        },
        project: {
          type: 'string',
          description: 'Optional registered project name from list_projects (ignored when an active task worktree lock is active).',
        },
      },
      required: ['path', 'target', 'replacement'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_command',
    description:
      'Execute a shell command strictly inside the workspace (or active task worktree). Output is truncated to 32KB per stream and destructive commands are blocked. Disabled in Read-Only mode.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          minLength: 1,
          description: 'Shell command to execute.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory inside the workspace (default ".").',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 120000,
          description: 'Command timeout in milliseconds (clamped 1000..120000, default 30000).',
        },
        project: {
          type: 'string',
          description: 'Optional registered project name from list_projects (ignored when an active task worktree lock is active).',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_projects',
    description:
      'List all registered workspace projects, their local paths, existence status, current Git branch, active worktree lock, and Read-Only safety mode state.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

const TOOL_HANDLERS = {
  list_dir: toolListDir,
  search_files: toolSearchFiles,
  read_file: toolReadFile,
  write_file: toolWriteFile,
  edit_file: toolEditFile,
  run_command: toolRunCommand,
  list_projects: toolListProjects,
};

export function hasWorkspaceTool(name) {
  return Object.prototype.hasOwnProperty.call(TOOL_HANDLERS, name);
}

export async function executeWorkspaceTool(name, args, { stateDir, fallbackWorkspaceDir, forceReadOnly = false } = {}) {
  const startMs = Date.now();
  const auditId = crypto.randomBytes(6).toString('hex');
  const safeArgs = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
  const argsSummary = summarizeToolArgs(name, safeArgs);
  const globalReadOnlyState = resolveReadOnlyState({
    stateDir,
    forceReadOnly,
    includeActiveTasks: false,
  });
  let readOnly = globalReadOnlyState.readOnly;
  const baseWs = resolveActiveWorkspace({ stateDir, fallbackWorkspaceDir });

  let ws = { ...baseWs, projectName: null };
  let diffPreview = null;

  const recordAudit = ({ ok, exitCode = null, errorCode = null, errorMessage = null }) => {
    appendAuditEntry(stateDir, {
      id: auditId,
      ts: Date.now(),
      tool: String(name || ''),
      workspace: ws.root,
      project: ws.projectName || null,
      readOnly: !!readOnly,
      argsSummary,
      ok: !!ok,
      durationMs: Math.max(0, Date.now() - startMs),
      exitCode: typeof exitCode === 'number' ? exitCode : null,
      diffPreview: diffPreview || null,
      errorCode: errorCode || null,
      errorMessage: errorMessage || null,
    });
  };

  try {
    const handler = TOOL_HANDLERS[name];
    if (!handler) {
      throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602, toolCode: 'UNKNOWN_TOOL' });
    }

    if (globalReadOnlyState.readOnly && MUTATING_TOOLS.has(name)) {
      // Preserve requested project name in audit entry if provided and no worktree lock
      if (!baseWs.activeWorktree && typeof safeArgs.project === 'string' && safeArgs.project.trim()) {
        ws = { ...baseWs, projectName: safeArgs.project.trim() };
      }
      throw makeToolError('READ_ONLY_MODE', READ_ONLY_ERROR_MESSAGE);
    }

    if (name !== 'list_projects') {
      ws = resolveWorkspaceForToolCall({
        stateDir,
        fallbackWorkspaceDir,
        project: safeArgs.project,
      });
    }

    const effectiveReadOnlyState = resolveReadOnlyState({
      stateDir,
      forceReadOnly,
      workspaceRoot: ws.root,
    });
    readOnly = effectiveReadOnlyState.readOnly;

    if (readOnly && MUTATING_TOOLS.has(name)) {
      const msg = effectiveReadOnlyState.blockingTaskId
        ? `Workspace MCP 当前处于只读安全模式（Read-Only，运行中任务 ${effectiveReadOnlyState.blockingTaskId} 已启用 readOnly），写文件与执行命令已禁用`
        : READ_ONLY_ERROR_MESSAGE;
      throw makeToolError('READ_ONLY_MODE', msg);
    }

    const result = await handler(ws.root, safeArgs, {
      stateDir,
      fallbackWorkspaceDir,
      forceReadOnly,
      setDiffPreview: (d) => { diffPreview = d; },
    });

    recordAudit({
      ok: true,
      exitCode: result && typeof result.exitCode === 'number' ? result.exitCode : null,
    });

    return {
      result,
      workspace: ws,
      diffPreview,
    };
  } catch (err) {
    const errorCode = (err && (err.toolCode || err.code)) || 'TOOL_ERROR';
    const errorMessage = (err && err.message) || String(err);
    recordAudit({
      ok: false,
      exitCode: null,
      errorCode,
      errorMessage,
    });
    throw err;
  }
}
