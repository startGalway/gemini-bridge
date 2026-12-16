// Protocol test: runs the relay on a test port and connects a MOCK extension
// (Node's built-in WebSocket) to verify the HTTP API, WS framing, result routing,
// serial queue and pacing without needing a browser.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 18765;
const BASE = 'http://127.0.0.1:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function check(cond, name, extra) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { console.error('  FAIL  ' + name + (extra ? ' :: ' + JSON.stringify(extra).slice(0, 500) : '')); process.exitCode = 1; }
}

const relay = spawn(process.execPath, [path.join(ROOT, 'relay', 'server.mjs')], {
  env: { ...process.env, GB_PORT: String(PORT), GB_MIN_INTERVAL_MS: '300', GB_JITTER_MS: '0', GB_DAILY_LIMIT: '7', GB_TIMEOUT_MS: '10000' },
  // NOTE: 'inherit' (not 'pipe') is used because this sandbox cannot create anonymous pipes for child stdio.
  stdio: ['ignore', 'inherit', 'inherit'],
});

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await fn()) return true; } catch (_) { /* retry */ }
    await sleep(100);
  }
  throw new Error('timeout waiting for ' + label);
}

let ws;
let received = 0;
let concurrent = 0;
let maxConcurrent = 0;
const askStartTimes = [];

try {
  await waitFor(async () => (await fetch(BASE + '/status')).ok, 8000, 'relay start');
  console.log('relay started');

  // status before any extension
  let st = await (await fetch(BASE + '/status')).json();
  check(st.ok && st.data.extensionConnected === false, 'status reports no extension yet', st);

  // HTTP token not configured; ask without ext should fail after waiting (use short-circuit: no, wait 20s is long). Skip.
  ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws?role=extension');
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = (e) => reject(new Error('ws error')); });
  ws.send(JSON.stringify({ type: 'hello', role: 'extension', version: 'mock-0.0.1', ua: 'node-test' }));
  await waitFor(async () => (await (await fetch(BASE + '/status')).json()).data.extensionConnected, 3000, 'extension registered');
  st = await (await fetch(BASE + '/status')).json();
  check(st.data.extensionConnected === true && st.data.extension.hello.version === 'mock-0.0.1', 'extension hello recorded', st);

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'welcome') return;
    if (msg.type !== 'cmd') return;
    received++;
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    if (msg.cmd === 'ask') askStartTimes.push(Date.now());
    const reply = (ok, data, error) => {
      concurrent--;
      ws.send(JSON.stringify({ type: 'result', id: msg.id, ok, data, error }));
    };
    const p = msg.payload || {};
    if (msg.cmd === 'ask') {
      if (String(p.prompt).includes('FAIL')) {
        setTimeout(() => reply(false, undefined, { code: 'NO_EDITOR', message: '未找到 Gemini 输入框' }), 50);
      } else if (String(p.prompt).includes('SLOW')) {
        setTimeout(() => reply(true, { text: 'slow answer to ' + p.prompt, elapsedMs: 1200 }), 700);
      } else {
        setTimeout(() => reply(true, { text: 'MOCKANSWER:' + p.prompt, elapsedMs: 50, newChat: p.newChat }), 80);
      }
    } else if (msg.cmd === 'probe') {
      setTimeout(() => reply(true, { url: 'https://gemini.google.com/app', editor: { tag: 'div' } }), 40);
    } else {
      reply(false, undefined, { code: 'UNKNOWN', message: 'bad cmd' });
    }
  };

  // 1) basic ask (explicit newChat: true) + default newChat: false
  let r = await (await fetch(BASE + '/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'hello bridge', newChat: true }) })).json();
  check(r.ok === true && r.data.text === 'MOCKANSWER:hello bridge', 'basic ask returns extension result', r);
  check(r.data.newChat === true, 'newChat flag passed through');
  let rDefault = await (await fetch(BASE + '/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'reuse chat' }) })).json();
  check(rDefault.ok === true && rDefault.data.newChat === false, 'newChat defaults to false (reuses current chat)', rDefault);

  // 2) probe
  r = await (await fetch(BASE + '/probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  check(r.ok === true && r.data.editor && r.data.editor.tag === 'div', 'probe returns diagnostics', r);

  // 3) error propagation
  r = await (await fetch(BASE + '/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'please FAIL now' }) })).json();
  check(r.ok === false && r.error.code === 'NO_EDITOR' && /输入框/.test(r.error.message), 'extension error propagated with code/message', r);

  // 4) queue: 3 concurrent asks must be serialized (maxConcurrent===1) and spaced >= ~300ms
  askStartTimes.length = 0;
  maxConcurrent = 0;
  const t0 = Date.now();
  const [a, b, c] = await Promise.all([
    fetch(BASE + '/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'SLOW one' }) }).then((x) => x.json()),
    fetch(BASE + '/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'two' }) }).then((x) => x.json()),
    fetch(BASE + '/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'three' }) }).then((x) => x.json()),
  ]);
  check(a.ok && b.ok && c.ok, 'queued asks all resolved ok', { a, b, c });
  check(a.data.text === 'MOCKANSWER:slow answer to SLOW one' || a.data.text === 'slow answer to SLOW one', 'first queued answer matches', a);
  check(maxConcurrent === 1, 'commands are strictly serial (maxConcurrent=' + maxConcurrent + ')');
  check(askStartTimes.length === 3 && askStartTimes[1] - askStartTimes[0] >= 280 && askStartTimes[2] - askStartTimes[1] >= 280, 'paced interval respected between asks', askStartTimes.map((t) => t - askStartTimes[0]));
  const total = Date.now() - t0;
  check(total >= 700 + 600, 'three asks took expected time (' + total + 'ms)');

  // 5) validation
  let resp = await fetch(BASE + '/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: '   ' }) });
  check(resp.status === 400, 'empty prompt rejected with 400', resp.status);
  resp = await fetch(BASE + '/nope');
  check(resp.status === 404, 'unknown route returns 404', resp.status);

  // 6) disconnect while a request is pending -> EXTENSION_DISCONNECTED
  const pending = fetch(BASE + '/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'SLOW disconnect' }) }).then((x) => x.json());
  await waitFor(async () => (await (await fetch(BASE + '/status')).json()).data.current !== null, 4000, 'job becomes current');
  ws.close();
  const dis = await pending;
  check(dis.ok === false && dis.error.code === 'EXTENSION_DISCONNECTED', 'pending ask fails with EXTENSION_DISCONNECTED when extension drops', dis);

  // 7) daily limit check (7 asks completed -> limit 7 reached, rejected with 429)
  const limitResp = await fetch(BASE + '/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'over limit' }) });
  const limitJson = await limitResp.json();
  check(limitResp.status === 429 && limitJson.ok === false && limitJson.error && limitJson.error.code === 'DAILY_LIMIT_EXCEEDED', 'daily limit enforced with 429 DAILY_LIMIT_EXCEEDED', { status: limitResp.status, limitJson });

  // 7) no extension: would wait 20s; instead just check status false
  await waitFor(async () => !(await (await fetch(BASE + '/status')).json()).data.extensionConnected, 3000, 'ext marked disconnected');
  st = await (await fetch(BASE + '/status')).json();
  check(st.data.extensionConnected === false, 'status shows disconnected');

  console.log('\nProtocol test ' + (process.exitCode ? 'FAILED' : 'PASSED') + ' (' + passed + ' checks)');
} catch (e) {
  console.error('TEST ERROR:', e);
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch (_) { /* ignore */ }
  relay.kill();
  await sleep(200);
  process.exit(process.exitCode || 0);
}
