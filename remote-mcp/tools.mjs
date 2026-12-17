// Workspace sandbox & 6 zero-dependency coding tools for Gemini Bridge Streamable HTTP MCP.
// Dynamically locks file/shell access to the active running task's git worktree when present.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_LIST_ENTRIES = 300;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024; // 1MB
const MAX_READ_FILE_BYTES = 10 * 1024 * 1024; // 10MB guard
const MAX_READ_LINES = 800;
const MAX_READ_OUTPUT_BYTES = 64 * 1024; // 64KB
const MAX_CMD_OUTPUT_BYTES = 32 * 1024; // 32KB per stream
const MAX_SYMLINK_HOPS = 20;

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
 * Resolves the active workspace root before every tool call:
 * 1. If <stateDir>/state.json has a task with status === 'running' and non-empty worktree, lock to that worktree.
 * 2. Otherwise use fallbackWorkspaceDir (GB_WORKSPACE_DIR / option) if set.
 * 3. Otherwise use state.settings.workspaceDir if set.
 * 4. Otherwise fallback to process.cwd().
 */
export function resolveActiveWorkspace({ stateDir, fallbackWorkspaceDir } = {}) {
  const parsed = readBridgeStateBestEffort(stateDir);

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
        activeWorktree: worktreeRoot,
        lockedByTaskId: typeof active.taskId === 'string' ? active.taskId : null,
        source: 'active-task-worktree',
      };
    }
  }

  if (typeof fallbackWorkspaceDir === 'string' && fallbackWorkspaceDir.trim()) {
    return {
      root: path.resolve(fallbackWorkspaceDir.trim()),
      activeWorktree: null,
      lockedByTaskId: null,
      source: 'env',
    };
  }

  const settingsDir = parsed && parsed.settings && typeof parsed.settings.workspaceDir === 'string'
    ? parsed.settings.workspaceDir.trim()
    : '';
  if (settingsDir) {
    return {
      root: path.resolve(settingsDir),
      activeWorktree: null,
      lockedByTaskId: null,
      source: 'state-settings',
    };
  }

  return {
    root: process.cwd(),
    activeWorktree: null,
    lockedByTaskId: null,
    source: 'cwd',
  };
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

export function toolWriteFile(rootDir, args = {}) {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw makeToolError('INVALID_ARGS', 'path is required');
  }
  if (typeof args.content !== 'string') {
    throw makeToolError('INVALID_ARGS', 'content must be a string');
  }

  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path);

  const parentDir = path.dirname(realPath);
  fs.mkdirSync(parentDir, { recursive: true });

  // Re-verify after creating parent directories
  const verified = resolveSafePath(rootReal, realPath);
  fs.writeFileSync(verified.realPath, args.content, 'utf8');

  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    bytesWritten: Buffer.byteLength(args.content, 'utf8'),
  };
}

export function toolEditFile(rootDir, args = {}) {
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
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description:
      'Create or overwrite a UTF-8 file inside the workspace (automatically creates parent directories).',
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
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description:
      'Perform an exact string replacement in a UTF-8 file inside the workspace. Errors if target is not found; returns match count.',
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
      },
      required: ['path', 'target', 'replacement'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_command',
    description:
      'Execute a shell command strictly inside the workspace (or active task worktree). Output is truncated to 32KB per stream and destructive commands are blocked.',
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
      },
      required: ['command'],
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
};

export function hasWorkspaceTool(name) {
  return Object.prototype.hasOwnProperty.call(TOOL_HANDLERS, name);
}

export async function executeWorkspaceTool(name, args, { stateDir, fallbackWorkspaceDir } = {}) {
  const handler = TOOL_HANDLERS[name];
  if (!handler) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
  }
  const ws = resolveActiveWorkspace({ stateDir, fallbackWorkspaceDir });
  const safeArgs = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
  const result = await handler(ws.root, safeArgs);
  return {
    result,
    workspace: ws,
  };
}
