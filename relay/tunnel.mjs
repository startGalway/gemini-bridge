// Zero-dependency Cloudflare Tunnel (cloudflared) lifecycle manager for Gemini Bridge.
// Supports:
//   - Quick Tunnel (zero-account): `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>`
//   - Named Tunnel (permanent domain): `cloudflared tunnel --no-autoupdate run --token <token>`
// Auto-locates system `cloudflared` or downloads the official standalone binary into `<stateDir>/bin/`.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const QUICK_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

function downloadAssetForPlatform() {
  const plat = process.platform;
  const arch = process.arch;
  const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download/';
  if (plat === 'win32') {
    const file = arch === 'ia32' ? 'cloudflared-windows-386.exe' : 'cloudflared-windows-amd64.exe';
    return { url: base + file, binaryName: 'cloudflared.exe', isTgz: false };
  }
  if (plat === 'linux') {
    const file = arch === 'arm64' ? 'cloudflared-linux-arm64' : 'cloudflared-linux-amd64';
    return { url: base + file, binaryName: 'cloudflared', isTgz: false };
  }
  if (plat === 'darwin') {
    const file = arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz';
    return { url: base + file, binaryName: 'cloudflared', isTgz: true };
  }
  return null;
}

export function findInstalledCloudflared(stateDir) {
  const envBin = process.env.GB_CLOUDFLARED_BIN && String(process.env.GB_CLOUDFLARED_BIN).trim();
  if (envBin && fs.existsSync(envBin)) return envBin;

  const asset = downloadAssetForPlatform();
  const managedPath = asset ? path.join(stateDir, 'bin', asset.binaryName) : null;
  if (managedPath && fs.existsSync(managedPath)) return managedPath;

  const whichCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const res = spawnSync(whichCmd, ['cloudflared'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    }
  } catch (_) { /* not in PATH */ }

  return null;
}

export async function ensureCloudflaredBinary(stateDir, { autoDownload = true, log = () => {} } = {}) {
  const existing = findInstalledCloudflared(stateDir);
  if (existing) return existing;

  if (!autoDownload) {
    throw new Error('未检测到 cloudflared（请安装 cloudflared 或允许自动下载）');
  }

  const asset = downloadAssetForPlatform();
  if (!asset) {
    throw new Error(`当前平台不支持自动下载 cloudflared (${process.platform}/${process.arch})，请手动安装`);
  }

  const binDir = path.join(stateDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const targetPath = path.join(binDir, asset.binaryName);

  log('downloading cloudflared from', asset.url);
  const res = await fetch(asset.url, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
  if (!res.ok) {
    throw new Error(`下载 cloudflared 失败 (HTTP ${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1024 * 1024) {
    throw new Error('下载的 cloudflared 文件异常过小，已中止');
  }

  if (asset.isTgz) {
    const tgzPath = path.join(binDir, 'cloudflared.tgz');
    fs.writeFileSync(tgzPath, buf);
    const ex = spawnSync('tar', ['-xzf', tgzPath, '-C', binDir], { encoding: 'utf8', timeout: 30000 });
    try { fs.unlinkSync(tgzPath); } catch (_) { /* ignore */ }
    if (ex.status !== 0 || !fs.existsSync(targetPath)) {
      throw new Error('解压 cloudflared.tgz 失败: ' + (ex.stderr || 'unknown error'));
    }
  } else {
    const tmpPath = targetPath + '.tmp';
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, targetPath);
  }

  if (process.platform !== 'win32') {
    try { fs.chmodSync(targetPath, 0o755); } catch (_) { /* ignore */ }
  }
  return targetPath;
}

export function normalizePublicUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch (_) {
    return '';
  }
}

export class TunnelManager {
  constructor({ stateDir, log = () => {} }) {
    this.stateDir = stateDir;
    this.log = log;
    this.proc = null;
    this.mode = null; // 'quick' | 'named'
    this.binaryPath = null;
    this.publicBaseUrl = null;
    this.startedAt = null;
    this.starting = false;
    this.lastError = null;
    this.lastExitCode = null;
    this.recentLogs = [];
    this.startPromise = null;
  }

  isRunning() {
    return !!(this.proc && this.proc.exitCode === null && this.proc.signalCode === null && !this.proc.killed);
  }

  _appendLog(line) {
    const clean = String(line || '').trim();
    if (!clean) return;
    this.recentLogs.push(clean.slice(0, 300));
    if (this.recentLogs.length > 30) this.recentLogs.shift();
  }

  getStatus({ mcpToken, tunnelToken, tunnelPublicUrl } = {}) {
    const running = this.isRunning();
    const hasTunnelToken = !!(typeof tunnelToken === 'string' && tunnelToken.trim());
    const cleanCustomUrl = normalizePublicUrl(tunnelPublicUrl || '');
    const effectiveBase = running
      ? (this.mode === 'quick' ? this.publicBaseUrl : (cleanCustomUrl || this.publicBaseUrl))
      : (hasTunnelToken && cleanCustomUrl ? cleanCustomUrl : null);

    return {
      running,
      starting: this.starting,
      mode: running ? this.mode : (hasTunnelToken ? 'named' : 'quick'),
      pid: running && this.proc ? this.proc.pid : null,
      startedAt: running ? this.startedAt : null,
      binaryPath: this.binaryPath || findInstalledCloudflared(this.stateDir),
      binaryInstalled: !!(this.binaryPath || findInstalledCloudflared(this.stateDir)),
      hasTunnelToken,
      tunnelPublicUrl: cleanCustomUrl || null,
      publicBaseUrl: effectiveBase || null,
      publicSecretMcpUrl: effectiveBase && mcpToken ? `${effectiveBase}/s/${mcpToken}/mcp` : null,
      publicBearerMcpUrl: effectiveBase ? `${effectiveBase}/mcp` : null,
      lastError: this.lastError,
      lastExitCode: this.lastExitCode,
    };
  }

  async start({ targetPort, mcpToken, tunnelToken, tunnelPublicUrl, mode = 'auto', autoDownload = true }) {
    if (this.isRunning()) {
      return { ok: true, data: this.getStatus({ mcpToken, tunnelToken, tunnelPublicUrl }) };
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = (async () => {
      this.starting = true;
      this.lastError = null;
      this.lastExitCode = null;
      this.publicBaseUrl = null;
      this.recentLogs = [];

      const hasToken = !!(typeof tunnelToken === 'string' && tunnelToken.trim());
      const resolvedMode = mode === 'quick'
        ? 'quick'
        : (mode === 'named' ? 'named' : (hasToken ? 'named' : 'quick'));

      if (resolvedMode === 'named' && !hasToken) {
        this.starting = false;
        this.lastError = 'Named Tunnel 模式需要先配置 Cloudflare Tunnel Token';
        return { ok: false, status: 400, error: { code: 'TUNNEL_TOKEN_REQUIRED', message: this.lastError } };
      }

      let binPath;
      try {
        binPath = await ensureCloudflaredBinary(this.stateDir, { autoDownload, log: this.log });
        this.binaryPath = binPath;
      } catch (e) {
        this.starting = false;
        this.lastError = String((e && e.message) || e);
        return { ok: false, status: 500, error: { code: 'CLOUDFLARED_UNAVAILABLE', message: this.lastError } };
      }

      const args = resolvedMode === 'named'
        ? ['tunnel', '--no-autoupdate', 'run', '--token', tunnelToken.trim()]
        : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${targetPort}`];

      let child;
      try {
        child = spawn(binPath, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (e) {
        this.starting = false;
        this.lastError = String((e && e.message) || e);
        return { ok: false, status: 500, error: { code: 'TUNNEL_SPAWN_FAILED', message: '启动 cloudflared 失败: ' + this.lastError } };
      }

      this.proc = child;
      this.mode = resolvedMode;
      this.startedAt = Date.now();
      if (resolvedMode === 'named') {
        this.publicBaseUrl = normalizePublicUrl(tunnelPublicUrl || '') || null;
      }

      let readyResolve;
      const readyPromise = new Promise((r) => { readyResolve = r; });
      let readySettled = false;
      const markReady = (val) => {
        if (readySettled) return;
        readySettled = true;
        readyResolve(val);
      };

      const onOutput = (chunk) => {
        const text = chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          this._appendLog(line);
          if (resolvedMode === 'quick') {
            const m = line.match(QUICK_URL_RE);
            if (m) {
              this.publicBaseUrl = m[0];
              markReady({ ok: true });
            }
          } else {
            if (/Registered tunnel connection|Connection .* registered/i.test(line)) {
              markReady({ ok: true });
            }
          }
        }
      };

      child.stdout.on('data', onOutput);
      child.stderr.on('data', onOutput);

      child.on('error', (err) => {
        this.lastError = String((err && err.message) || err);
        if (this.proc === child) this.proc = null;
        markReady({ ok: false, reason: this.lastError });
      });

      child.on('exit', (code, signal) => {
        this.lastExitCode = code != null ? code : signal;
        if (this.proc === child) {
          this.proc = null;
          this.startedAt = null;
        }
        if (!readySettled) {
          const tail = this.recentLogs.slice(-3).join(' | ');
          this.lastError = `cloudflared 提前退出 (${this.lastExitCode})${tail ? ': ' + tail : ''}`;
          markReady({ ok: false, reason: this.lastError });
        }
      });

      // Wait up to 20s for Quick Tunnel URL (or 8s for Named Tunnel connection confirmation).
      const waitMs = resolvedMode === 'quick' ? 20000 : 8000;
      const timeoutTimer = setTimeout(() => {
        if (resolvedMode === 'named' && this.isRunning()) {
          // Named tunnel is running even if log line format differs.
          markReady({ ok: true });
        } else {
          markReady({ ok: false, reason: '等待 cloudflared 分配公网地址超时（' + waitMs + 'ms）' });
        }
      }, waitMs);

      const outcome = await readyPromise;
      clearTimeout(timeoutTimer);
      this.starting = false;

      if (!outcome.ok) {
        await this.stop();
        this.lastError = outcome.reason || '启动隧道失败';
        return { ok: false, status: 500, error: { code: 'TUNNEL_START_FAILED', message: this.lastError } };
      }

      return { ok: true, data: this.getStatus({ mcpToken, tunnelToken, tunnelPublicUrl }) };
    })();

    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async stop() {
    const proc = this.proc;
    this.proc = null;
    this.startedAt = null;
    this.publicBaseUrl = null;
    this.starting = false;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      proc.once('exit', finish);
      proc.once('close', finish);
      try { proc.kill('SIGTERM'); } catch (_) { finish(); return; }
      setTimeout(() => { if (!done) { try { proc.kill('SIGKILL'); } catch (_) {} } }, 1500);
      setTimeout(finish, 2500);
    });
  }

  killSync() {
    const proc = this.proc;
    this.proc = null;
    this.startedAt = null;
    this.publicBaseUrl = null;
    this.starting = false;
    if (proc && proc.exitCode === null && proc.signalCode === null && !proc.killed) {
      try { proc.kill(); } catch (_) { /* ignore */ }
    }
  }
}
