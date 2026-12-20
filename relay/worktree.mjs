// Relay-native Git Worktree Lifecycle Manager for Gemini Bridge (v0.5.2).
// Uses zero-dependency child_process.execFile('git', ...) (no shell interpolation)
// with canonical realpath validation so worktree paths and branch names remain safe.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const GIT_TIMEOUT_MS = 20000;
const MAX_DIFF_BYTES = 2 * 1024 * 1024; // 2MB unified diff cap
const MAX_UNTRACKED_FILES = 25;
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;

function runGit(args, { cwd, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_DIFF_BYTES + 512 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr && String(stderr).trim()) || (err && err.message) || String(err);
          const wrapped = new Error(msg);
          wrapped.stdout = String(stdout || '');
          wrapped.stderr = String(stderr || '');
          wrapped.code = err.code;
          reject(wrapped);
          return;
        }
        resolve({
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      }
    );
  });
}

function canonicalPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch (_) {
    return resolved;
  }
}

function sameCanonicalPath(a, b) {
  if (!a || !b) return false;
  const ca = canonicalPath(a);
  const cb = canonicalPath(b);
  return process.platform === 'win32'
    ? ca.toLowerCase() === cb.toLowerCase()
    : ca === cb;
}

function isInsideCanonicalDir(childPath, parentDir) {
  const parent = canonicalPath(parentDir);
  const child = canonicalPath(childPath);
  const rel = path.relative(parent, child);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function sanitizeSlug(raw) {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function isValidBranchName(branch) {
  if (typeof branch !== 'string') return false;
  const b = branch.trim();
  if (!b || b.length > 120) return false;
  if (b.startsWith('-') || b.startsWith('/') || b.endsWith('/') || b.endsWith('.') || b.endsWith('.lock')) return false;
  if (b.includes('..') || b.includes('@{') || b.includes('//') || /[\s~^:?*[\]\\]/.test(b)) return false;
  return /^[A-Za-z0-9._/-]+$/.test(b);
}

function synthesizeUntrackedFileDiff(worktreeRoot, relPosixPath) {
  try {
    const absPath = path.resolve(worktreeRoot, relPosixPath);
    if (!isInsideCanonicalDir(absPath, worktreeRoot)) return '';
    const st = fs.lstatSync(absPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_UNTRACKED_FILE_BYTES) return '';
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) {
      return `diff --git a/${relPosixPath} b/${relPosixPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPosixPath} differ\n`;
    }
    const text = buf.toString('utf8');
    const lines = text.length === 0 ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    const hunkHeader = lines.length > 0 ? `@@ -0,0 +1,${lines.length} @@\n` : '';
    const plusLines = lines.map((line) => `+${line}`).join('\n');
    return (
      `diff --git a/${relPosixPath} b/${relPosixPath}\n` +
      `new file mode 100644\n` +
      `--- /dev/null\n` +
      `+++ b/${relPosixPath}\n` +
      hunkHeader +
      (plusLines ? plusLines + '\n' : '')
    );
  } catch (_) {
    return '';
  }
}

export async function createManagedWorktree({
  repo,
  workerId,
  branch,
  worktree,
  stateDir,
  taskStore,
}) {
  if (typeof repo !== 'string' || !repo.trim()) {
    return {
      ok: false,
      status: 400,
      error: { code: 'INVALID_REPO', message: 'createWorktree requires a non-empty repo path' },
    };
  }

  const rawRepoPath = path.resolve(repo.trim());
  let repoStat;
  try {
    repoStat = fs.statSync(rawRepoPath);
  } catch (_) {
    return {
      ok: false,
      status: 400,
      error: { code: 'REPO_NOT_FOUND', message: `Git repository path does not exist: ${rawRepoPath}` },
    };
  }
  if (!repoStat.isDirectory()) {
    return {
      ok: false,
      status: 400,
      error: { code: 'INVALID_REPO', message: `Repository path is not a directory: ${rawRepoPath}` },
    };
  }

  let repoRoot;
  try {
    const top = await runGit(['-C', rawRepoPath, 'rev-parse', '--show-toplevel']);
    repoRoot = canonicalPath(top.stdout.trim());
  } catch (e) {
    return {
      ok: false,
      status: 400,
      error: { code: 'NOT_A_GIT_REPO', message: `Not a valid git repository (${rawRepoPath}): ${e.message}` },
    };
  }

  let baseBranch = 'HEAD';
  let baseCommit = '';
  try {
    const br = await runGit(['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD']);
    baseBranch = br.stdout.trim() || 'HEAD';
  } catch (_) { /* ignore */ }
  try {
    const rev = await runGit(['-C', repoRoot, 'rev-parse', 'HEAD']);
    baseCommit = rev.stdout.trim();
  } catch (_) {
    return {
      ok: false,
      status: 400,
      error: { code: 'EMPTY_GIT_REPO', message: 'Git repository must have at least one initial commit before creating a worktree' },
    };
  }

  const wtHex = crypto.randomBytes(4).toString('hex');
  const id = `wt-${wtHex}`;
  const slug = sanitizeSlug(workerId) || wtHex;
  const resolvedWorkerId = (typeof workerId === 'string' && workerId.trim())
    ? workerId.trim()
    : `w-${slug}`;

  const requestedBranch = (typeof branch === 'string' && branch.trim())
    ? branch.trim()
    : `gb-worker-${slug}-${wtHex.slice(0, 4)}`;
  if (!isValidBranchName(requestedBranch)) {
    return {
      ok: false,
      status: 400,
      error: { code: 'INVALID_BRANCH', message: `Invalid git branch name: ${requestedBranch}` },
    };
  }

  const managedRoot = path.join(path.resolve(stateDir), 'worktrees');
  const targetPath = (typeof worktree === 'string' && worktree.trim())
    ? path.resolve(worktree.trim())
    : path.join(managedRoot, id);

  if (sameCanonicalPath(targetPath, repoRoot)) {
    return {
      ok: false,
      status: 400,
      error: { code: 'INVALID_WORKTREE_PATH', message: 'Worktree path cannot be identical to the source repository root' },
    };
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  // Check if the requested branch already exists locally
  let branchExists = false;
  try {
    await runGit(['-C', repoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${requestedBranch}`]);
    branchExists = true;
  } catch (_) {
    branchExists = false;
  }

  try {
    const addArgs = branchExists
      ? ['-C', repoRoot, 'worktree', 'add', targetPath, requestedBranch]
      : ['-C', repoRoot, 'worktree', 'add', '-b', requestedBranch, targetPath];
    await runGit(addArgs);
  } catch (e) {
    return {
      ok: false,
      status: 400,
      error: { code: 'WORKTREE_CREATE_FAILED', message: `git worktree add failed: ${e.message}` },
    };
  }

  const canonicalWtPath = canonicalPath(targetPath);
  const now = Date.now();
  const record = {
    id,
    worktreeId: id,
    repo: repoRoot,
    baseBranch,
    baseCommit,
    branch: requestedBranch,
    path: canonicalWtPath,
    worktree: canonicalWtPath,
    managedInStateDir: isInsideCanonicalDir(canonicalWtPath, managedRoot),
    workerId: resolvedWorkerId,
    taskId: null,
    status: 'active',
    createdAt: now,
    updatedAt: now,
    mergedAt: null,
  };

  if (taskStore) {
    taskStore.upsertWorktree(record);
  }

  return { ok: true, status: 201, data: record };
}

async function enrichWorktreeSummary(wt) {
  let exists = false;
  try {
    exists = Boolean(wt.path && fs.existsSync(wt.path) && fs.statSync(wt.path).isDirectory());
  } catch (_) {
    exists = false;
  }

  let dirty = false;
  let changedCount = 0;
  let headCommit = null;
  if (exists) {
    try {
      const st = await runGit(['-C', wt.path, 'status', '--porcelain'], { timeoutMs: 3000 });
      const lines = st.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      changedCount = lines.length;
      dirty = changedCount > 0;
    } catch (_) { /* ignore */ }
    try {
      const rev = await runGit(['-C', wt.path, 'rev-parse', '--short', 'HEAD'], { timeoutMs: 3000 });
      headCommit = rev.stdout.trim() || null;
    } catch (_) { /* ignore */ }
  }

  return {
    ...wt,
    exists,
    dirty,
    changedCount,
    headCommit,
  };
}

export async function listManagedWorktrees({ taskStore }) {
  const list = taskStore ? taskStore.listWorktrees() : [];
  const enriched = await Promise.all(list.map((wt) => enrichWorktreeSummary(wt)));
  return { ok: true, status: 200, data: { worktrees: enriched } };
}

export async function getManagedWorktreeDiff({ id, taskStore }) {
  const wt = taskStore ? taskStore.getWorktree(id) : null;
  if (!wt) {
    return {
      ok: false,
      status: 404,
      error: { code: 'WORKTREE_NOT_FOUND', message: `Worktree not found: ${id}` },
    };
  }

  let exists = false;
  try {
    exists = fs.existsSync(wt.path) && fs.statSync(wt.path).isDirectory();
  } catch (_) {
    exists = false;
  }
  if (!exists) {
    return {
      ok: false,
      status: 404,
      error: { code: 'WORKTREE_MISSING_ON_DISK', message: `Worktree directory no longer exists: ${wt.path}` },
    };
  }

  const wtRoot = canonicalPath(wt.path);
  const baseRef = wt.baseCommit || (isValidBranchName(wt.baseBranch) ? wt.baseBranch : 'HEAD');

  let trackedDiff = '';
  let stat = '';
  const changedFilesMap = new Map();

  try {
    const d = await runGit(['-C', wtRoot, 'diff', baseRef]);
    trackedDiff = d.stdout;
  } catch (_) {
    try {
      const dFallback = await runGit(['-C', wtRoot, 'diff', 'HEAD']);
      trackedDiff = dFallback.stdout;
    } catch (__) { /* ignore */ }
  }

  try {
    const st = await runGit(['-C', wtRoot, 'diff', '--stat', baseRef]);
    stat = st.stdout.trim();
  } catch (_) { /* ignore */ }

  try {
    const ns = await runGit(['-C', wtRoot, 'diff', '--name-status', baseRef]);
    for (const rawLine of ns.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\t+/);
      if (parts.length >= 2) {
        const filePath = parts[parts.length - 1];
        changedFilesMap.set(filePath, { status: parts[0], path: filePath });
      }
    }
  } catch (_) { /* ignore */ }

  let untrackedDiff = '';
  try {
    const ut = await runGit(['-C', wtRoot, 'ls-files', '--others', '--exclude-standard']);
    const untrackedFiles = ut.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, MAX_UNTRACKED_FILES);
    for (const relFile of untrackedFiles) {
      changedFilesMap.set(relFile, { status: 'A', path: relFile, untracked: true });
      untrackedDiff += synthesizeUntrackedFileDiff(wtRoot, relFile);
    }
  } catch (_) { /* ignore */ }

  let fullDiff = trackedDiff;
  if (untrackedDiff) {
    fullDiff = fullDiff ? (fullDiff.replace(/\n?$/, '\n') + untrackedDiff) : untrackedDiff;
  }
  if (fullDiff.length > MAX_DIFF_BYTES) {
    fullDiff = fullDiff.slice(0, MAX_DIFF_BYTES) + '\n... [diff truncated]\n';
  }

  const changedFiles = Array.from(changedFilesMap.values());
  return {
    ok: true,
    status: 200,
    data: {
      id: wt.id,
      worktreeId: wt.id,
      repo: wt.repo,
      branch: wt.branch,
      baseBranch: wt.baseBranch,
      path: wtRoot,
      worktree: wtRoot,
      status: wt.status,
      diff: fullDiff,
      stat,
      changedFiles,
      clean: fullDiff.trim().length === 0,
    },
  };
}

export async function mergeManagedWorktree({ id, options = {}, taskStore }) {
  const wt = taskStore ? taskStore.getWorktree(id) : null;
  if (!wt) {
    return {
      ok: false,
      status: 404,
      error: { code: 'WORKTREE_NOT_FOUND', message: `Worktree not found: ${id}` },
    };
  }

  if (!wt.repo || !fs.existsSync(wt.repo)) {
    return {
      ok: false,
      status: 400,
      error: { code: 'REPO_NOT_FOUND', message: `Source repository does not exist: ${wt.repo}` },
    };
  }

  if (!isValidBranchName(wt.branch)) {
    return {
      ok: false,
      status: 400,
      error: { code: 'INVALID_BRANCH', message: `Invalid worktree branch: ${wt.branch}` },
    };
  }

  const repoRoot = canonicalPath(wt.repo);
  const targetBranch = (options && typeof options.targetBranch === 'string' && options.targetBranch.trim())
    ? options.targetBranch.trim()
    : null;

  if (targetBranch) {
    if (!isValidBranchName(targetBranch)) {
      return {
        ok: false,
        status: 400,
        error: { code: 'INVALID_BRANCH', message: `Invalid targetBranch: ${targetBranch}` },
      };
    }
    try {
      await runGit(['-C', repoRoot, 'checkout', targetBranch]);
    } catch (e) {
      return {
        ok: false,
        status: 400,
        error: { code: 'CHECKOUT_FAILED', message: `Failed to checkout ${targetBranch}: ${e.message}` },
      };
    }
  }

  const commitMessage = (options && typeof options.message === 'string' && options.message.trim())
    ? options.message.trim().slice(0, 500)
    : '';
  const squash = Boolean(options && options.squash === true);

  let mergeOutput = '';
  try {
    if (squash) {
      const sq = await runGit(['-C', repoRoot, 'merge', '--squash', wt.branch]);
      mergeOutput = sq.stdout.trim();
      const st = await runGit(['-C', repoRoot, 'status', '--porcelain']);
      if (st.stdout.trim()) {
        const msg = commitMessage || `Merge worktree ${wt.branch} (squash)`;
        const cm = await runGit(['-C', repoRoot, 'commit', '-m', msg]);
        mergeOutput += '\n' + cm.stdout.trim();
      }
    } else {
      const mergeArgs = commitMessage
        ? ['-C', repoRoot, 'merge', '--no-ff', '-m', commitMessage, wt.branch]
        : ['-C', repoRoot, 'merge', '--no-edit', wt.branch];
      const mg = await runGit(mergeArgs);
      mergeOutput = mg.stdout.trim();
    }
  } catch (e) {
    if (!squash) {
      try { await runGit(['-C', repoRoot, 'merge', '--abort']); } catch (_) { /* ignore */ }
    }
    return {
      ok: false,
      status: 409,
      error: {
        code: 'MERGE_CONFLICT',
        message: `git merge failed for ${wt.branch}: ${e.message}`,
      },
    };
  }

  let headCommit = null;
  try {
    const rev = await runGit(['-C', repoRoot, 'rev-parse', 'HEAD']);
    headCommit = rev.stdout.trim() || null;
  } catch (_) { /* ignore */ }

  const updated = taskStore
    ? taskStore.upsertWorktree({
      ...wt,
      status: 'merged',
      mergedAt: Date.now(),
    })
    : { ...wt, status: 'merged', mergedAt: Date.now() };

  return {
    ok: true,
    status: 200,
    data: {
      ...updated,
      merged: true,
      headCommit,
      output: mergeOutput,
    },
  };
}

export async function removeManagedWorktree({ id, deleteBranch = false, stateDir, taskStore }) {
  const wt = taskStore ? taskStore.getWorktree(id) : null;
  if (!wt) {
    return {
      ok: false,
      status: 404,
      error: { code: 'WORKTREE_NOT_FOUND', message: `Worktree not found: ${id}` },
    };
  }

  if (wt.path && wt.repo && sameCanonicalPath(wt.path, wt.repo)) {
    return {
      ok: false,
      status: 400,
      error: { code: 'UNSAFE_WORKTREE_DELETE', message: 'Refusing to delete source repository root' },
    };
  }

  const repoExists = Boolean(wt.repo && fs.existsSync(wt.repo));
  const repoRoot = repoExists ? canonicalPath(wt.repo) : '';

  if (repoRoot && wt.path) {
    try {
      await runGit(['-C', repoRoot, 'worktree', 'remove', '--force', wt.path]);
    } catch (_) {
      try {
        await runGit(['-C', repoRoot, 'worktree', 'prune']);
      } catch (__) { /* ignore */ }
    }
  }

  // Clean up remaining directory only if it sits inside managed <stateDir>/worktrees
  const managedRoot = stateDir ? path.join(path.resolve(stateDir), 'worktrees') : '';
  if (wt.path && fs.existsSync(wt.path) && managedRoot && isInsideCanonicalDir(wt.path, managedRoot)) {
    try {
      fs.rmSync(canonicalPath(wt.path), { recursive: true, force: true });
    } catch (_) { /* ignore */ }
    if (repoRoot) {
      try { await runGit(['-C', repoRoot, 'worktree', 'prune']); } catch (_) { /* ignore */ }
    }
  }

  let branchDeleted = false;
  const shouldDeleteBranch = Boolean(deleteBranch || wt.status === 'merged');
  if (
    shouldDeleteBranch &&
    repoRoot &&
    isValidBranchName(wt.branch) &&
    wt.branch !== wt.baseBranch &&
    wt.branch !== 'main' &&
    wt.branch !== 'master'
  ) {
    try {
      await runGit(['-C', repoRoot, 'branch', '-D', wt.branch]);
      branchDeleted = true;
    } catch (_) { /* ignore */ }
  }

  if (taskStore) {
    taskStore.deleteWorktree(wt.id);
  }

  return {
    ok: true,
    status: 200,
    data: {
      id: wt.id,
      worktreeId: wt.id,
      removed: true,
      branchDeleted,
      path: wt.path,
      branch: wt.branch,
    },
  };
}
