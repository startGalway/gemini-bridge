#!/usr/bin/env node
// Gemini Bridge - Cross-platform user-level background daemon service manager.
// Zero dependencies. Supports Linux (systemd --user), macOS (LaunchAgents), and Windows (Startup .cmd + schtasks).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PORT = 8765;

const SYSTEMD_UNIT_NAME = 'gemini-bridge.service';
const LAUNCHD_LABEL = 'com.gemini-bridge.relay';
const WIN_TASK_NAME = 'GeminiBridgeRelay';

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function systemdQuote(val) {
  return '"' + String(val || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function resolveHomeAndActivation(targetHome, activate) {
  const realHome = os.homedir();
  const home = targetHome ? path.resolve(targetHome) : (process.env.HOME ? path.resolve(process.env.HOME) : realHome);
  const customHome = path.resolve(home) !== path.resolve(realHome);
  const shouldActivate = typeof activate === 'boolean' ? activate : !customHome;
  return { home, customHome, shouldActivate };
}

function getServicePaths(home, platform = process.platform) {
  if (platform === 'linux') {
    return {
      manager: 'systemd-user',
      serviceFile: path.join(home, '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME),
      logDir: path.join(home, '.gemini-bridge', 'logs'),
    };
  }
  if (platform === 'darwin') {
    return {
      manager: 'launchd',
      serviceFile: path.join(home, 'Library', 'LaunchAgents', LAUNCHD_LABEL + '.plist'),
      logDir: path.join(home, '.gemini-bridge', 'logs'),
    };
  }
  if (platform === 'win32') {
    const appData = (!home || home === os.homedir()) && process.env.APPDATA
      ? process.env.APPDATA
      : path.join(home, 'AppData', 'Roaming');
    const startupDir = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    return {
      manager: 'windows-startup',
      serviceFile: path.join(startupDir, 'gemini-bridge-relay.cmd'),
      helperScript: path.join(home, '.gemini-bridge', 'start-relay-daemon.cmd'),
      logDir: path.join(home, '.gemini-bridge', 'logs'),
    };
  }
  return {
    manager: 'unsupported',
    serviceFile: path.join(home, '.gemini-bridge', 'gemini-bridge-daemon.sh'),
    logDir: path.join(home, '.gemini-bridge', 'logs'),
  };
}

function systemdWorkingDirectory(val) {
  return String(val || '').replace(/[\r\n]/g, '').replace(/%/g, '%%');
}

export function buildSystemdUnit({ nodePath, relayEntry, rootDir, port, prefix, workspace, token }) {
  const envLines = [
    'PassEnvironment=DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR WAYLAND_DISPLAY',
    'Environment=' + systemdQuote('GB_PORT=' + port),
  ];
  if (prefix) envLines.push('Environment=' + systemdQuote('GB_PROMPT_PREFIX=' + prefix));
  if (workspace) envLines.push('Environment=' + systemdQuote('GB_WORKSPACE_DIR=' + workspace));
  if (token) envLines.push('Environment=' + systemdQuote('GB_TOKEN=' + token));

  return [
    '[Unit]',
    'Description=Gemini Bridge Local HTTP/WebSocket Relay',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    'WorkingDirectory=' + systemdWorkingDirectory(rootDir),
    'ExecStart=' + systemdQuote(nodePath) + ' ' + systemdQuote(relayEntry),
    'Restart=on-failure',
    'RestartSec=3',
    ...envLines,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function buildLaunchdPlist({ nodePath, relayEntry, rootDir, logDir, port, prefix, workspace, token }) {
  const envEntries = [
    '    <key>GB_PORT</key>',
    '    <string>' + xmlEscape(String(port)) + '</string>',
  ];
  if (prefix) {
    envEntries.push('    <key>GB_PROMPT_PREFIX</key>', '    <string>' + xmlEscape(prefix) + '</string>');
  }
  if (workspace) {
    envEntries.push('    <key>GB_WORKSPACE_DIR</key>', '    <string>' + xmlEscape(workspace) + '</string>');
  }
  if (token) {
    envEntries.push('    <key>GB_TOKEN</key>', '    <string>' + xmlEscape(token) + '</string>');
  }

  const outLog = path.join(logDir, 'relay.out.log');
  const errLog = path.join(logDir, 'relay.err.log');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>' + LAUNCHD_LABEL + '</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>' + xmlEscape(nodePath) + '</string>',
    '    <string>' + xmlEscape(relayEntry) + '</string>',
    '  </array>',
    '  <key>WorkingDirectory</key>',
    '  <string>' + xmlEscape(rootDir) + '</string>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...envEntries,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    '  <string>' + xmlEscape(outLog) + '</string>',
    '  <key>StandardErrorPath</key>',
    '  <string>' + xmlEscape(errLog) + '</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function buildWindowsCmd({ nodePath, relayEntry, rootDir, port, prefix, workspace, token }) {
  const lines = [
    '@echo off',
    'setlocal',
    'cd /d "' + rootDir + '"',
    'set "GB_PORT=' + String(port) + '"',
  ];
  if (prefix) lines.push('set "GB_PROMPT_PREFIX=' + String(prefix).replace(/"/g, '') + '"');
  if (workspace) lines.push('set "GB_WORKSPACE_DIR=' + String(workspace).replace(/"/g, '') + '"');
  if (token) lines.push('set "GB_TOKEN=' + String(token).replace(/"/g, '') + '"');
  lines.push('start "GeminiBridgeRelay" /min "' + nodePath + '" "' + relayEntry + '"');
  lines.push('endlocal');
  lines.push('');
  return lines.join('\r\n');
}

export async function installDaemon(options = {}) {
  const port = Number.isInteger(Number(options.port)) && Number(options.port) > 0
    ? Number(options.port)
    : DEFAULT_PORT;
  const prefix = options.prefix ? String(options.prefix).trim() : '';
  const workspace = options.workspace ? path.resolve(String(options.workspace).trim()) : '';
  const token = options.token ? String(options.token).trim() : '';
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : DEFAULT_ROOT;
  const relayEntry = path.join(rootDir, 'relay', 'server.mjs');
  const nodePath = process.execPath;
  const platform = options.platform || process.platform;
  const { home, shouldActivate } = resolveHomeAndActivation(options.targetHome, options.activate);
  const paths = getServicePaths(home, platform);

  fs.mkdirSync(paths.logDir, { recursive: true });
  fs.mkdirSync(path.dirname(paths.serviceFile), { recursive: true });

  let enabled = false;
  let hint = null;

  if (platform === 'linux') {
    const unitContent = buildSystemdUnit({ nodePath, relayEntry, rootDir, port, prefix, workspace, token });
    fs.writeFileSync(paths.serviceFile, unitContent, 'utf8');

    if (shouldActivate) {
      try {
        execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe', timeout: 8000 });
        execFileSync('systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT_NAME], { stdio: 'pipe', timeout: 10000 });
        enabled = true;
      } catch (e) {
        const msg = (e && e.stderr ? String(e.stderr).trim() : '') || (e && e.message) || String(e);
        hint =
          'systemd user bus is unavailable (' + msg.split('\n')[0].slice(0, 140) + '). ' +
          'Unit file was generated at ' + paths.serviceFile + '. ' +
          'On a desktop session run: systemctl --user daemon-reload && systemctl --user enable --now ' + SYSTEMD_UNIT_NAME;
      }
    } else {
      hint = 'Service file generated at ' + paths.serviceFile + ' (activation skipped for custom targetHome).';
    }
  } else if (platform === 'darwin') {
    const plistContent = buildLaunchdPlist({
      nodePath,
      relayEntry,
      rootDir,
      logDir: paths.logDir,
      port,
      prefix,
      workspace,
      token,
    });
    fs.writeFileSync(paths.serviceFile, plistContent, 'utf8');

    if (shouldActivate) {
      try {
        try {
          execFileSync('launchctl', ['unload', paths.serviceFile], { stdio: 'pipe', timeout: 5000 });
        } catch (_) { /* ignore if not loaded yet */ }
        execFileSync('launchctl', ['load', '-w', paths.serviceFile], { stdio: 'pipe', timeout: 8000 });
        enabled = true;
      } catch (e) {
        const msg = (e && e.stderr ? String(e.stderr).trim() : '') || (e && e.message) || String(e);
        hint =
          'launchctl activation skipped (' + msg.split('\n')[0].slice(0, 140) + '). ' +
          'Plist generated at ' + paths.serviceFile + '. Run: launchctl load -w "' + paths.serviceFile + '"';
      }
    } else {
      hint = 'LaunchAgent plist generated at ' + paths.serviceFile + ' (activation skipped for custom targetHome).';
    }
  } else if (platform === 'win32') {
    const cmdContent = buildWindowsCmd({ nodePath, relayEntry, rootDir, port, prefix, workspace, token });
    if (paths.helperScript) {
      fs.mkdirSync(path.dirname(paths.helperScript), { recursive: true });
      fs.writeFileSync(paths.helperScript, cmdContent, 'utf8');
    }
    fs.writeFileSync(paths.serviceFile, cmdContent, 'utf8');
    enabled = true;

    if (shouldActivate && paths.helperScript) {
      try {
        execFileSync(
          'schtasks',
          ['/Create', '/TN', WIN_TASK_NAME, '/TR', '"' + paths.helperScript + '"', '/SC', 'ONLOGON', '/F'],
          { stdio: 'pipe', timeout: 8000, windowsHide: true },
        );
      } catch (_) {
        hint = 'Startup .cmd installed at ' + paths.serviceFile + ' (schtasks logon registration optional/skipped).';
      }
    }
  } else {
    const shContent = [
      '#!/usr/bin/env sh',
      'cd "' + rootDir + '" || exit 1',
      'export GB_PORT="' + port + '"',
      prefix ? 'export GB_PROMPT_PREFIX="' + prefix.replace(/"/g, '\\"') + '"' : '',
      workspace ? 'export GB_WORKSPACE_DIR="' + workspace.replace(/"/g, '\\"') + '"' : '',
      token ? 'export GB_TOKEN="' + token.replace(/"/g, '\\"') + '"' : '',
      'exec "' + nodePath + '" "' + relayEntry + '"',
      '',
    ].filter(Boolean).join('\n');
    fs.writeFileSync(paths.serviceFile, shContent, { encoding: 'utf8', mode: 0o755 });
    hint = 'Generated fallback daemon launcher script at ' + paths.serviceFile;
  }

  return {
    ok: true,
    action: 'install',
    platform,
    manager: paths.manager,
    serviceFile: paths.serviceFile,
    serviceFileWritten: true,
    enabled,
    port,
    rootDir,
    targetHome: home,
    hint,
  };
}

export async function uninstallDaemon(options = {}) {
  const platform = options.platform || process.platform;
  const { home, shouldActivate } = resolveHomeAndActivation(options.targetHome, options.activate);
  const paths = getServicePaths(home, platform);
  const removedFiles = [];

  if (platform === 'linux' && shouldActivate) {
    try {
      execFileSync('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME], { stdio: 'pipe', timeout: 8000 });
    } catch (_) { /* ignore */ }
  } else if (platform === 'darwin' && shouldActivate) {
    try {
      execFileSync('launchctl', ['unload', '-w', paths.serviceFile], { stdio: 'pipe', timeout: 8000 });
    } catch (_) { /* ignore */ }
  } else if (platform === 'win32' && shouldActivate) {
    try {
      execFileSync('schtasks', ['/Delete', '/TN', WIN_TASK_NAME, '/F'], { stdio: 'pipe', timeout: 8000, windowsHide: true });
    } catch (_) { /* ignore */ }
  }

  if (fs.existsSync(paths.serviceFile)) {
    fs.rmSync(paths.serviceFile, { force: true });
    removedFiles.push(paths.serviceFile);
  }
  if (paths.helperScript && fs.existsSync(paths.helperScript)) {
    fs.rmSync(paths.helperScript, { force: true });
    removedFiles.push(paths.helperScript);
  }

  if (platform === 'linux' && shouldActivate) {
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe', timeout: 8000 });
    } catch (_) { /* ignore */ }
  }

  return {
    ok: true,
    action: 'uninstall',
    platform,
    manager: paths.manager,
    serviceFile: paths.serviceFile,
    removedFiles,
    targetHome: home,
  };
}

export async function daemonStatus(options = {}) {
  const port = Number.isInteger(Number(options.port)) && Number(options.port) > 0
    ? Number(options.port)
    : (Number(process.env.GB_PORT) || DEFAULT_PORT);
  const platform = options.platform || process.platform;
  const { home, shouldActivate } = resolveHomeAndActivation(options.targetHome, options.activate);
  const paths = getServicePaths(home, platform);
  const installed = fs.existsSync(paths.serviceFile);

  let serviceActive = false;
  let serviceState = installed ? 'installed' : 'not_installed';

  if (installed && shouldActivate) {
    if (platform === 'linux') {
      try {
        const out = execFileSync('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 5000,
        }).trim();
        serviceState = out || 'unknown';
        serviceActive = out === 'active';
      } catch (e) {
        const out = (e && e.stdout ? String(e.stdout).trim() : '') || 'inactive';
        serviceState = out;
      }
    } else if (platform === 'darwin') {
      try {
        execFileSync('launchctl', ['list', LAUNCHD_LABEL], { stdio: 'pipe', timeout: 5000 });
        serviceActive = true;
        serviceState = 'loaded';
      } catch (_) {
        serviceState = 'unloaded';
      }
    } else if (platform === 'win32') {
      serviceActive = true;
      serviceState = 'startup_script_present';
    }
  }

  let relayOnline = false;
  let relayVersion = null;
  if (shouldActivate) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/status', { signal: AbortSignal.timeout(1200) });
      if (res.ok) {
        const json = await res.json();
        if (json && json.ok && json.data) {
          relayOnline = true;
          relayVersion = json.data.version || null;
        }
      }
    } catch (_) { /* offline */ }
  }

  return {
    ok: true,
    action: 'status',
    platform,
    manager: paths.manager,
    serviceFile: paths.serviceFile,
    installed,
    serviceActive,
    serviceState,
    port,
    relayOnline,
    relayVersion,
    targetHome: home,
  };
}

function parseCliArgs(argv) {
  const opts = {
    action: 'status',
    port: Number(process.env.GB_PORT) || DEFAULT_PORT,
    prefix: process.env.GB_PROMPT_PREFIX || '',
    workspace: process.env.GB_WORKSPACE_DIR || '',
    token: process.env.GB_TOKEN || '',
    rootDir: DEFAULT_ROOT,
    targetHome: undefined,
    platform: undefined,
    activate: undefined,
    json: false,
    help: false,
  };

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error('Missing value for ' + a);
      return argv[++i];
    };
    if (a === '--port') opts.port = Number(next());
    else if (a === '--prefix') opts.prefix = String(next()).trim();
    else if (a === '--workspace') opts.workspace = path.resolve(String(next()).trim());
    else if (a === '--token') opts.token = String(next()).trim();
    else if (a === '--root') opts.rootDir = path.resolve(String(next()).trim());
    else if (a === '--target-home') opts.targetHome = path.resolve(String(next()).trim());
    else if (a === '--platform') opts.platform = String(next()).trim();
    else if (a === '--no-activate') opts.activate = false;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('-')) throw new Error('Unknown option: ' + a);
    else positional.push(a);
  }

  if (positional.length > 0) {
    opts.action = positional[0].toLowerCase();
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Gemini Bridge Daemon Manager\n\n' +
      'Usage:\n' +
      '  node scripts/daemon.mjs <install|uninstall|status> [--port 8765] [--prefix @workspace]\n' +
      '                          [--workspace <dir>] [--token <tok>] [--target-home <dir>] [--json]\n'
    );
    return;
  }

  let res;
  if (opts.action === 'install') {
    res = await installDaemon(opts);
  } else if (opts.action === 'uninstall' || opts.action === 'remove') {
    res = await uninstallDaemon(opts);
  } else if (opts.action === 'status') {
    res = await daemonStatus(opts);
  } else {
    throw new Error('Unknown daemon action: ' + opts.action + ' (expected install, uninstall, or status)');
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return;
  }

  if (res.action === 'install') {
    process.stdout.write('Daemon installed (' + res.manager + '): ' + res.serviceFile + '\n');
    process.stdout.write('Enabled: ' + (res.enabled ? 'yes' : 'no (file generated)') + '\n');
    if (res.hint) process.stdout.write('Hint: ' + res.hint + '\n');
  } else if (res.action === 'uninstall') {
    process.stdout.write('Daemon uninstalled (' + res.manager + ')\n');
    if (res.removedFiles.length) {
      process.stdout.write('Removed: ' + res.removedFiles.join(', ') + '\n');
    }
  } else {
    process.stdout.write(
      'Daemon (' + res.manager + '): ' + (res.installed ? 'INSTALLED' : 'NOT INSTALLED') +
      ' [state=' + res.serviceState + ']\n' +
      'Service file: ' + res.serviceFile + '\n' +
      'Relay port ' + res.port + ': ' + (res.relayOnline ? 'ONLINE (v' + res.relayVersion + ')' : 'OFFLINE') + '\n'
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli().catch((err) => {
    process.stderr.write('[daemon error] ' + String((err && err.message) || err) + '\n');
    process.exit(1);
  });
}
