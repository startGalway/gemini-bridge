// End-to-end test of the real MV3 extension inside real Chrome, driven against a
// local Gemini-like fixture page (no Google account or external network needed).
//
//   node tests/e2e-chrome.mjs
//
// Env:
//   GB_CHROME       path to chrome.exe (default: standard install path)
//   GB_E2E_HEADED=1 run headed instead of headless=new
//   GB_E2E_KEEP=1   keep the temporary profile and processes for inspection

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from './fixture-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const CHROME = process.env.GB_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const RELAY_PORT = Number(process.env.GB_PORT || 8765);
const DEBUG_PORT = Number(process.env.GB_E2E_DEBUG_PORT || 9333);
const BASE = 'http://127.0.0.1:' + RELAY_PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
function check(cond, name, extra) {
  if (cond) { passed++; console.log('  PASS  ' + name); return true; }
  console.log('  FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 700) : ''));
  process.exitCode = 1;
  return false;
}

async function waitFor(fn, ms, label, interval = 150) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < ms) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(interval);
  }
  throw new Error('timeout waiting for ' + label + (lastErr ? ' (' + lastErr.message + ')' : ''));
}

async function relayCall(method, p, body, timeoutMs = 120000) {
  const res = await fetch(BASE + p, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.json();
}

async function cdpEval(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch (_) {} reject(new Error('cdp eval timeout')); }, 8000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== 1) return;
      clearTimeout(timer); ws.close();
      if (m.error) reject(new Error(JSON.stringify(m.error)));
      else resolve(m.result && m.result.result && m.result.result.value);
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('cdp ws error')); };
  });
}

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-e2e-'));
const debugLog = path.join(profileDir, 'chrome_debug.log');
let relay = null;
let chrome = null;
let fixture = null;

async function cleanup() {
  try { if (chrome && chrome.pid) spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
  try { if (relay) relay.kill(); } catch (_) {}
  try { if (fixture) await fixture.close(); } catch (_) {}
  await sleep(400);
  if (process.env.GB_E2E_KEEP !== '1') {
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch (_) {}
  }
}

try {
  if (!fs.existsSync(CHROME)) throw new Error('Chrome not found at ' + CHROME);

  // 1) Relay
  relay = spawn(process.execPath, [path.join(ROOT, 'relay', 'server.mjs')], {
    env: { ...process.env, GB_PORT: String(RELAY_PORT), GB_MIN_INTERVAL_MS: '0', GB_JITTER_MS: '0', GB_TIMEOUT_MS: '40000' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await waitFor(async () => (await relayCall('GET', '/status')).ok, 8000, 'relay start');
  console.log('relay is up at ' + BASE);

  // 2) Fixture page
  fixture = await startFixtureServer({ port: 8788 });
  console.log('fixture page at ' + fixture.url);

  // 3) Chrome with the unpacked extension in a throwaway profile (never touches the user's real profile)
  const args = [
    '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + profileDir,
    '--load-extension=' + EXT_DIR,
    '--disable-extensions-except=' + EXT_DIR,
    '--remote-debugging-port=' + DEBUG_PORT,
    '--window-size=1280,900',
    '--enable-logging', '--log-file=' + debugLog,
    '--disable-features=Translate,DisableLoadExtensionCommandLineSwitch',
    'about:blank',
  ];
  if (process.env.GB_E2E_HEADED !== '1') args.unshift('--headless=new');
  console.log('launching Chrome: ' + CHROME + ' ' + args.filter((a) => !a.startsWith('--user-data-dir')).join(' '));
  chrome = spawn(CHROME, args, { stdio: 'ignore', detached: false });

  await waitFor(async () => (await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/version')).ok, 25000, 'Chrome DevTools endpoint');
  console.log('Chrome DevTools is up');

  // 4) Wait for the extension service worker to connect to the relay
  let st = null;
  try {
    st = await waitFor(async () => {
      const s = await relayCall('GET', '/status');
      return s.data && s.data.extensionConnected ? s : null;
    }, 20000, 'extension WebSocket connection');
  } catch (e) {
    console.log('!! extension did not connect. Diagnostics:');
    try {
      const targets = await (await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/list')).json();
      console.log('   targets: ' + targets.map((t) => t.type + ' | ' + t.url).join('\n            '));
    } catch (_) { console.log('   (could not list targets)'); }
    try {
      const logText = fs.readFileSync(debugLog, 'utf8');
      const lines = logText.split(/\r?\n/).filter((l) => /extension|Extension|load-extension|manifest/i.test(l));
      console.log('   chrome log extension lines:\n' + lines.slice(-25).map((l) => '     ' + l.slice(0, 300)).join('\n'));
      console.log('   chrome log tail:\n' + logText.split(/\r?\n/).slice(-15).map((l) => '     ' + l.slice(0, 300)).join('\n'));
    } catch (ee) { console.log('   (no chrome log: ' + ee.message + ')'); }
    throw e;
  }
  check(st.data.extensionConnected === true, 'extension auto-connected to local relay');
  check(st.data.extension.hello && st.data.extension.hello.version === '0.1.0', 'hello frame carries extension version 0.1.0', st.data.extension);
  const swTargets = await (await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/list')).json();
  console.log('  info  targets: ' + swTargets.map((t) => t.type + ' | ' + (t.url || '').slice(0, 90)).join(' ; '));

  // 5) Open the fixture tab (content script is injected there automatically)
  const created = await (await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/new?' + encodeURIComponent(fixture.url), { method: 'PUT' })).json();
  await sleep(1200);
  const pageTarget = await waitFor(async () => {
    const list = await (await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/list')).json();
    return list.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1:8788/'));
  }, 8000, 'fixture target');
  const pageWs = pageTarget.webSocketDebuggerUrl;
  const domCount = () => cdpEval(pageWs, 'document.querySelectorAll("model-response").length');

  // 6) probe via relay -> background -> content script
  let r = await relayCall('POST', '/probe', {});
  check(r.ok === true, 'probe succeeds through extension', r);
  if (r.ok) {
    check(r.data.editor && r.data.editor.tag === 'div' && /ql-editor/.test(r.data.editor.cls || ''), 'probe finds the contenteditable prompt box', r.data.editor);
    check(r.data.sendButtons.length >= 1, 'probe finds the send button', r.data.sendButtons);
    check(r.data.newChatButtons.length >= 1, 'probe finds the new-chat button', r.data.newChatButtons);
  }

  // 7) ask #1 (default new chat)
  let t0 = Date.now();
  r = await relayCall('POST', '/ask', { prompt: '你好，测试一下：1+1 等于几？', newChat: true, timeoutMs: 30000, stableMs: 600 });
  check(r.ok === true, 'ask #1 returns ok (' + (Date.now() - t0) + 'ms)', r);
  if (r.ok) {
    check(/收到你的问题/.test(r.data.text) && /1\+1=2/.test(r.data.text), 'answer text is extracted correctly', r.data.text);
    check(r.data.newChat === true, 'new chat was clicked before asking', { newChat: r.data.newChat });
    check(r.data.insertMethod === 'execCommand', 'prompt inserted with execCommand insertText', { insertMethod: r.data.insertMethod });
    check(typeof r.data.elapsedMs === 'number' && r.data.elapsedMs >= 600, 'elapsedMs reported (' + r.data.elapsedMs + ')');
  }
  check((await domCount()) === 1, 'fixture DOM has exactly one model-response after ask #1');

  // 8) ask #2 in the SAME chat -> baseline tracking must not return the old answer
  r = await relayCall('POST', '/ask', { prompt: '第二个问题：请继续当前对话', newChat: false, timeoutMs: 30000, stableMs: 600 });
  check(r.ok === true, 'ask #2 (no new chat) returns ok', r);
  if (r.ok) {
    check(/第二个问题/.test(r.data.text) && !/你好，测试一下/.test(r.data.text), 'ask #2 returns only the NEW answer', r.data.text);
    check(r.data.newChat === false, 'newChat=false honored');
  }
  check((await domCount()) === 2, 'fixture DOM now has two model-responses');

  // 9) ask #3 -> new chat again, page resets, answer still extracted
  r = await relayCall('POST', '/ask', { prompt: '第三个问题：重新开一个新对话', newChat: true, timeoutMs: 30000, stableMs: 600 });
  check(r.ok === true, 'ask #3 (new chat again) returns ok', r);
  if (r.ok) {
    check(/第三个问题/.test(r.data.text) && !/第二个问题/.test(r.data.text), 'ask #3 answer is from the fresh chat', r.data.text);
    check(r.data.newChat === true, 'new chat clicked again');
  }
  check((await domCount()) === 1, 'fixture DOM reset to one model-response after new chat');

  // 10) multi-line prompt
  r = await relayCall('POST', '/ask', { prompt: '第四问，第一行\n第二行：多行输入测试', newChat: false, timeoutMs: 30000, stableMs: 600 });
  check(r.ok === true, 'multi-line prompt returns ok', r);
  if (r.ok) check(/第四问，第一行\s+第二行：多行输入测试/.test(r.data.text), 'multi-line prompt preserved', r.data.text);

  // 11) status counters
  const st2 = (await relayCall('GET', '/status')).data;
  check(st2.asksCompleted >= 4 && st2.extensionConnected === true, 'status shows completed asks', st2);

  console.log('\nChrome E2E ' + (process.exitCode ? 'FAILED' : 'PASSED') + ' (' + passed + ' checks)');
} catch (e) {
  console.error('\nE2E ERROR: ' + (e && e.stack || e));
  try {
    const logText = fs.readFileSync(debugLog, 'utf8');
    console.log('--- chrome log tail ---\n' + logText.split(/\r?\n/).slice(-25).join('\n'));
  } catch (_) { /* no log */ }
  process.exitCode = 1;
} finally {
  await cleanup();
  process.exit(process.exitCode || 0);
}
