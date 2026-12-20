#!/usr/bin/env node
// Targeted unit tests for:
// 1. scripts/daemon.mjs: unquoted WorkingDirectory=, space & % handling, PassEnvironment=
// 2. agent/ask.mjs: discoverRelayUrl() auto-discovery from extension/relay-defaults.json + precedence
// 3. scripts/setup.mjs: buildExternalMcpRecommendation() and buildLinuxDisplayHint()
//
// Strictly isolated: uses temp directories, never touches live systemd, ~/.gemini-bridge/,
// or extension/relay-defaults.json.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildSystemdUnit, installDaemon } from '../scripts/daemon.mjs';
import { discoverRelayUrl } from '../agent/ask.mjs';
import { buildExternalMcpRecommendation, buildLinuxDisplayHint } from '../scripts/setup.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
function check(cond, name, extra) {
  if (cond) {
    passed++;
    console.log('  PASS  ' + name);
  } else {
    console.error('  FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 600) : ''));
    process.exitCode = 1;
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-daemon-port-test-'));

try {
  // -------------------------------------------------------------------------
  // 1. scripts/daemon.mjs: systemd unit generation & validation
  // -------------------------------------------------------------------------
  console.log('\n--- 1. daemon.mjs systemd unit ---');

  const unitPlain = buildSystemdUnit({
    nodePath: process.execPath,
    relayEntry: '/tmp/my dir/relay/server.mjs',
    rootDir: '/tmp/my dir/100%repo',
    port: 8767,
    prefix: '@webcodex',
    workspace: '/tmp/ws',
    token: 'tok-123',
  });

  const wdLine = unitPlain.split('\n').find((l) => l.startsWith('WorkingDirectory=')) || '';
  const passEnvLine = unitPlain.split('\n').find((l) => l.startsWith('PassEnvironment=')) || '';
  const execStartLine = unitPlain.split('\n').find((l) => l.startsWith('ExecStart=')) || '';

  check(
    wdLine === 'WorkingDirectory=/tmp/my dir/100%%repo',
    'buildSystemdUnit emits unquoted WorkingDirectory= with spaces preserved and % escaped to %%',
    { wdLine },
  );
  check(
    !wdLine.includes('"') && !wdLine.includes("'"),
    'WorkingDirectory= contains no surrounding quotes',
    { wdLine },
  );
  check(
    ['DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'WAYLAND_DISPLAY']
      .every((k) => passEnvLine.includes(k)),
    'buildSystemdUnit emits PassEnvironment= with all required GUI env vars',
    { passEnvLine },
  );
  check(
    execStartLine.includes(JSON.stringify(process.execPath)) &&
    execStartLine.includes('/tmp/my dir/relay/server.mjs'),
    'buildSystemdUnit preserves quoted ExecStart= for paths with spaces',
    { execStartLine },
  );
  check(
    unitPlain.includes('Environment="GB_PORT=8767"') &&
    unitPlain.includes('Environment="GB_PROMPT_PREFIX=@webcodex"') &&
    unitPlain.includes('Environment="GB_WORKSPACE_DIR=/tmp/ws"') &&
    unitPlain.includes('Environment="GB_TOKEN=tok-123"'),
    'buildSystemdUnit writes GB_PORT/GB_PROMPT_PREFIX/GB_WORKSPACE_DIR/GB_TOKEN Environment= entries',
  );

  // Verify installDaemon writes the unquoted unit to an isolated targetHome (no systemd activation)
  const fakeHome = path.join(tmpDir, 'fake-home');
  const installRes = await installDaemon({
    port: 8767,
    rootDir: ROOT,
    targetHome: fakeHome,
    platform: 'linux',
    activate: false,
  });
  const writtenUnit = fs.readFileSync(installRes.serviceFile, 'utf8');
  const writtenWdLine = writtenUnit.split('\n').find((l) => l.startsWith('WorkingDirectory=')) || '';
  check(
    installRes.ok === true &&
    installRes.enabled === false &&
    writtenWdLine === 'WorkingDirectory=' + ROOT.replace(/%/g, '%%') &&
    writtenUnit.includes('PassEnvironment=DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR WAYLAND_DISPLAY'),
    'installDaemon writes valid unquoted WorkingDirectory= and PassEnvironment= into isolated targetHome',
    { serviceFile: installRes.serviceFile, writtenWdLine },
  );

  // Validate syntax with systemd-analyze verify when available
  let hasSystemdAnalyze = false;
  try {
    execFileSync('which', ['systemd-analyze'], { stdio: 'ignore' });
    hasSystemdAnalyze = true;
  } catch (_) { /* not installed */ }
  if (hasSystemdAnalyze) {
    let verifyOk = true;
    let verifyErr = '';
    try {
      execFileSync('systemd-analyze', ['verify', '--man=no', installRes.serviceFile], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      const stderr = String(e.stderr || e.message || '');
      // Ignore unrelated system unit errors; only fail if our unit itself is flagged
      if (stderr.includes(path.basename(installRes.serviceFile))) {
        verifyOk = false;
        verifyErr = stderr;
      }
    }
    check(
      verifyOk,
      'systemd-analyze verify accepts generated unit file with no unit-file errors',
      verifyErr,
    );
  }

  // -------------------------------------------------------------------------
  // 2. agent/ask.mjs: discoverRelayUrl() & precedence rules
  // -------------------------------------------------------------------------
  console.log('\n--- 2. ask.mjs relay URL auto-discovery ---');

  const defaults8767 = path.join(tmpDir, 'relay-defaults-8767.json');
  fs.writeFileSync(defaults8767, '{ "relayUrl": "ws://127.0.0.1:8767/ws" }\n', 'utf8');

  const defaultsMalformed = path.join(tmpDir, 'relay-defaults-bad.json');
  fs.writeFileSync(defaultsMalformed, '{ not valid json', 'utf8');

  const defaultsRemote = path.join(tmpDir, 'relay-defaults-remote.json');
  fs.writeFileSync(defaultsRemote, '{ "relayUrl": "wss://evil.example:9999/ws" }\n', 'utf8');

  const defaultsMissing = path.join(tmpDir, 'does-not-exist.json');

  check(
    discoverRelayUrl({ explicitRelay: '', env: {}, defaultsFile: defaults8767 }) === 'http://127.0.0.1:8767',
    'auto-discovers http://127.0.0.1:8767 from ws://127.0.0.1:8767/ws',
  );
  check(
    discoverRelayUrl({
      explicitRelay: 'http://127.0.0.1:9001/',
      env: { GB_RELAY: 'http://127.0.0.1:9002', GB_PORT: '9003' },
      defaultsFile: defaults8767,
    }) === 'http://127.0.0.1:9001',
    'explicit --relay beats GB_RELAY, GB_PORT, and relay-defaults.json',
  );
  check(
    discoverRelayUrl({
      explicitRelay: '',
      env: { GB_RELAY: 'http://127.0.0.1:9002/', GB_PORT: '9003' },
      defaultsFile: defaults8767,
    }) === 'http://127.0.0.1:9002',
    'GB_RELAY beats GB_PORT and relay-defaults.json',
  );
  check(
    discoverRelayUrl({
      explicitRelay: '',
      env: { GB_PORT: '9003' },
      defaultsFile: defaults8767,
    }) === 'http://127.0.0.1:9003',
    'GB_PORT beats relay-defaults.json',
  );
  check(
    discoverRelayUrl({ explicitRelay: '', env: {}, defaultsFile: defaultsMalformed }) === 'http://127.0.0.1:8765',
    'falls back to http://127.0.0.1:8765 on malformed relay-defaults.json',
  );
  check(
    discoverRelayUrl({ explicitRelay: '', env: {}, defaultsFile: defaultsRemote }) === 'http://127.0.0.1:8765',
    'ignores non-loopback host in relay-defaults.json and falls back to 8765',
  );
  check(
    discoverRelayUrl({ explicitRelay: '', env: {}, defaultsFile: defaultsMissing }) === 'http://127.0.0.1:8765',
    'falls back to http://127.0.0.1:8765 when relay-defaults.json is missing',
  );

  // Also verify live repo extension/relay-defaults.json is read by default
  const repoDefaultsPort = (() => {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'relay-defaults.json'), 'utf8'));
    return new URL(raw.relayUrl).port;
  })();
  check(
    discoverRelayUrl({ explicitRelay: '', env: {} }) === 'http://127.0.0.1:' + repoDefaultsPort,
    'default discoverRelayUrl() reads repo extension/relay-defaults.json (port ' + repoDefaultsPort + ')',
  );

  // -------------------------------------------------------------------------
  // 3. scripts/setup.mjs: recommendation & Linux display hints
  // -------------------------------------------------------------------------
  console.log('\n--- 3. setup.mjs recommendation & display hint helpers ---');

  const recWebcodex = buildExternalMcpRecommendation({
    detectedExternalMcps: ['other-mcp', 'webcodex'],
    workspaceMcpMode: 'builtin',
    externalConnector: '',
    connectorExplicit: false,
  });
  check(
    recWebcodex &&
    recWebcodex.recommendedConnector === '@webcodex' &&
    recWebcodex.workspaceMcpMode === 'external' &&
    recWebcodex.prefixScope === 'coding' &&
    recWebcodex.command.includes('--connector @webcodex --prefix-scope coding'),
    'buildExternalMcpRecommendation prefers @webcodex when detected in builtin mode',
    recWebcodex,
  );

  const recNoneWhenExternal = buildExternalMcpRecommendation({
    detectedExternalMcps: ['webcodex'],
    workspaceMcpMode: 'external',
    externalConnector: '@webcodex',
    connectorExplicit: false,
  });
  check(
    recNoneWhenExternal === null,
    'buildExternalMcpRecommendation returns null when already in external mode',
  );

  const recNoneWhenExplicit = buildExternalMcpRecommendation({
    detectedExternalMcps: ['webcodex'],
    workspaceMcpMode: 'builtin',
    externalConnector: '',
    connectorExplicit: true,
  });
  check(
    recNoneWhenExplicit === null,
    'buildExternalMcpRecommendation returns null when connector was explicitly chosen',
  );

  const hintMissingDisplay = buildLinuxDisplayHint({
    platform: 'linux',
    env: {},
    launchingBrowser: true,
    workerBrowserResult: null,
  });
  check(
    typeof hintMissingDisplay === 'string' &&
    hintMissingDisplay.includes('DISPLAY') &&
    hintMissingDisplay.includes('XAUTHORITY') &&
    hintMissingDisplay.includes('daemon.mjs install'),
    'buildLinuxDisplayHint reports missing DISPLAY/XAUTHORITY when launching browser on Linux',
    hintMissingDisplay,
  );

  const hintWaylandOk = buildLinuxDisplayHint({
    platform: 'linux',
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    launchingBrowser: true,
    workerBrowserResult: null,
  });
  check(
    hintWaylandOk === null,
    'buildLinuxDisplayHint returns null when WAYLAND_DISPLAY is present and launch has not failed',
    hintWaylandOk,
  );

  const hintDisplayNoXauth = buildLinuxDisplayHint({
    platform: 'linux',
    env: { DISPLAY: ':0' },
    launchingBrowser: true,
    workerBrowserResult: { ok: false, running: false },
  });
  check(
    typeof hintDisplayNoXauth === 'string' && hintDisplayNoXauth.includes('XAUTHORITY'),
    'buildLinuxDisplayHint flags missing XAUTHORITY when DISPLAY is set and launch failed',
    hintDisplayNoXauth,
  );

  const hintNonLinux = buildLinuxDisplayHint({
    platform: 'darwin',
    env: {},
    launchingBrowser: true,
    workerBrowserResult: null,
  });
  check(
    hintNonLinux === null,
    'buildLinuxDisplayHint returns null on non-Linux platforms',
  );

  console.log('\ndaemon-port-discovery-test ' + (process.exitCode ? 'FAILED' : 'PASSED') + ' (' + passed + ' checks)');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
