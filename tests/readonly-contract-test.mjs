// Targeted unit tests for:
// 1. Task-level readOnly contract wording, persistence, inheritance, and createWorktree conflict
// 2. Concurrent per-task readOnly enforcement in remote-mcp/tools.mjs
// 3. Inline JSON extraction (fenced priority + bare JSON{...} / json\n{...} fallback)
// 4. MCP stdio server schema (readOnly) and extension/relay-defaults.json auto-discovery
// 5. Relay HTTP /tasks, /workers/:id/followup, /ask readOnly validation and WS payload forwarding

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  TaskStore,
  buildWrappedPrompt,
  extractInlineResultJson,
} from '../relay/task-store.mjs';
import {
  executeWorkspaceTool,
  resolveReadOnlyMode,
} from '../remote-mcp/tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MCP_SERVER = path.join(ROOT, 'mcp', 'server.mjs');
const RELAY_SERVER = path.join(ROOT, 'relay', 'server.mjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
}

function runMcpRpc(messages, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      const responses = stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      resolve({ code, responses, stderr });
    });
    for (const msg of messages) {
      child.stdin.write(JSON.stringify(msg) + '\n');
    }
    child.stdin.end();
  });
}

async function waitForHealth(baseUrl, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return true;
    } catch (_) { /* booting */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  return false;
}

await test('buildWrappedPrompt emits STRICT READ-ONLY contract even for codingTask/@webcodex/worktree', () => {
  const extPrompt = buildWrappedPrompt({
    prompt: 'Audit src/index.js',
    projectDir: '/tmp/my-repo',
    promptPrefix: '@webcodex',
    doneMarker: '<<TASK_DONE>>',
    externalCodingContract: true,
    readOnly: true,
  });
  assert.match(extPrompt, /STRICT READ-ONLY/);
  assert.match(extPrompt, /read-only inspection/i);
  assert.match(extPrompt, /NEVER create, modify, overwrite, or delete/i);
  assert.doesNotMatch(extPrompt, /inspect\/edit files/i);
  assert.doesNotMatch(extPrompt, /edit files and run commands/i);
  assert.match(extPrompt, /Do NOT write any result file to disk/i);
  assert.match(extPrompt, /<<TASK_DONE>>/);
  assert.match(extPrompt, /Audit src\/index\.js/);

  const builtinPrompt = buildWrappedPrompt({
    prompt: 'Inspect worktree',
    worktree: '/tmp/wt-ro',
    branch: 'feat/ro',
    resultFile: '/tmp/result.json',
    doneMarker: '<<TASK_DONE>>',
    requireResultFile: true,
    readOnly: true,
  });
  assert.match(builtinPrompt, /STRICT READ-ONLY/);
  assert.doesNotMatch(builtinPrompt, /inspect\/edit files/i);
  assert.doesNotMatch(builtinPrompt, /write a JSON summary file to:/i);
  assert.match(builtinPrompt, /Do NOT write any result file to disk/i);
});

await test('TaskStore rejects readOnly:true + createWorktree:true with READ_ONLY_CONFLICT', () => {
  const tmpDir = makeTempDir('gb-ro-conflict-');
  try {
    const store = new TaskStore({ stateDir: tmpDir });
    assert.throws(
      () => store.createTask({
        prompt: 'Should fail',
        repo: tmpDir,
        createWorktree: true,
        readOnly: true,
      }),
      (err) => err && err.code === 'READ_ONLY_CONFLICT'
    );
  } finally {
    cleanupDir(tmpDir);
  }
});

await test('TaskStore persists readOnly, inherits on worker followup, and allows explicit override', () => {
  const tmpDir = makeTempDir('gb-ro-inherit-');
  try {
    const store = new TaskStore({ stateDir: tmpDir });
    const first = store.createTask({
      prompt: 'Inspect repo',
      connector: '@webcodex',
      projectDir: '/tmp/proj-a',
      codingTask: true,
      readOnly: true,
    });
    assert.equal(first.task.readOnly, true);
    assert.equal(first.worker.readOnly, true);
    assert.match(first.task.wrappedPrompt, /STRICT READ-ONLY/);
    assert.doesNotMatch(first.task.wrappedPrompt, /edit files/i);

    const followup = store.createTask({
      workerId: first.worker.workerId,
      prompt: 'Check another file',
    });
    assert.equal(followup.task.readOnly, true);
    assert.equal(followup.worker.readOnly, true);
    assert.match(followup.task.wrappedPrompt, /STRICT READ-ONLY/);

    // Inherited readOnly also rejects createWorktree: true
    assert.throws(
      () => store.createTask({
        workerId: first.worker.workerId,
        prompt: 'Try creating worktree',
        repo: tmpDir,
        createWorktree: true,
      }),
      (err) => err && err.code === 'READ_ONLY_CONFLICT'
    );

    // Reloading state from disk preserves readOnly
    const reloaded = new TaskStore({ stateDir: tmpDir });
    assert.equal(reloaded.getWorker(first.worker.workerId).readOnly, true);
    assert.equal(reloaded.getTask(first.task.taskId).readOnly, true);

    // Explicit readOnly: false overrides inherited worker setting
    const writable = reloaded.createTask({
      workerId: first.worker.workerId,
      prompt: 'Now apply patch',
      readOnly: false,
    });
    assert.equal(writable.task.readOnly, false);
    assert.equal(writable.worker.readOnly, false);
    assert.match(writable.task.wrappedPrompt, /inspect\/edit files/i);
  } finally {
    cleanupDir(tmpDir);
  }
});

await test('extractInlineResultJson handles fenced priority and bare JSON{...} / json\\n{...} fallback', () => {
  // Bare JSON glued to opening brace before <<TASK_DONE>>
  const bareGlued = 'Done checking.\n\nJSON{\n"status": "done",\n"summary": "Audited files",\n"filesChanged": [],\n"testsRun": [],\n"notes": "nested {brace} in string"\n}\n<<TASK_DONE>>';
  assert.deepEqual(extractInlineResultJson(bareGlued, '<<TASK_DONE>>'), {
    status: 'done',
    summary: 'Audited files',
    filesChanged: [],
    testsRun: [],
    notes: 'nested {brace} in string',
  });

  // Lowercase json\n{...} at end of reply with no doneMarker
  const bareNewline = 'Inspection finished.\njson\n{"status":"done","summary":"No marker","meta":{"k":"v"}}';
  assert.deepEqual(extractInlineResultJson(bareNewline, '<<TASK_DONE>>'), {
    status: 'done',
    summary: 'No marker',
    meta: { k: 'v' },
  });

  // Fenced ```json block has higher priority than trailing bare JSON{...}
  const fencedVsBare = [
    '```json',
    '{"status":"done","summary":"from fence","filesChanged":[],"testsRun":[],"notes":"winner"}',
    '```',
    'JSON{"status":"done","summary":"from bare","notes":"should lose"}',
    '<<TASK_DONE>>',
  ].join('\n');
  assert.deepEqual(extractInlineResultJson(fencedVsBare, '<<TASK_DONE>>'), {
    status: 'done',
    summary: 'from fence',
    filesChanged: [],
    testsRun: [],
    notes: 'winner',
  });

  // Malformed bare JSON never throws and returns null
  assert.equal(extractInlineResultJson('JSON{not valid json\n<<TASK_DONE>>', '<<TASK_DONE>>'), null);

  // Task with trailing non-JSON prose after bare JSON should not match mid-body snippet
  assert.equal(extractInlineResultJson('Example JSON{"a":1} followed by more prose.\n<<TASK_DONE>>', '<<TASK_DONE>>'), null);
});

await test('remote-mcp enforces per-task readOnly concurrently by workspace scope', async () => {
  const tmpDir = makeTempDir('gb-rmcp-ro-');
  const wsReadOnly = path.join(tmpDir, 'ws-ro');
  const wsWritable = path.join(tmpDir, 'ws-rw');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(wsReadOnly, { recursive: true });
  fs.mkdirSync(wsWritable, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(wsReadOnly, 'a.txt'), 'hello', 'utf8');
  fs.writeFileSync(path.join(wsWritable, 'b.txt'), 'world', 'utf8');

  try {
    const store = new TaskStore({ stateDir });
    store.updateSettings({
      workspaceDir: wsWritable,
      remoteMcpReadOnly: false,
      workspaceProjects: [
        { name: 'ro', path: wsReadOnly },
        { name: 'rw', path: wsWritable },
      ],
    });

    // Case 1: running readOnly task scoped to projectDir=wsReadOnly (no worktree lock)
    const { task: roProjTask } = store.createTask({
      prompt: 'Inspect ws-ro',
      projectDir: wsReadOnly,
      connector: 'builtin',
      readOnly: true,
    });
    store.markRunning(roProjTask.taskId);

    // Read is allowed on wsReadOnly
    const readRes = await executeWorkspaceTool('read_file', { path: 'a.txt', project: 'ro' }, { stateDir });
    assert.match(readRes.result.content, /hello/);

    // Mutating tools are blocked on wsReadOnly with READ_ONLY_MODE
    for (const [tool, args] of [
      ['write_file', { path: 'x.txt', content: 'nope', project: 'ro' }],
      ['edit_file', { path: 'a.txt', target: 'hello', replacement: 'bye', project: 'ro' }],
      ['run_command', { command: 'echo nope', project: 'ro' }],
    ]) {
      await assert.rejects(
        () => executeWorkspaceTool(tool, args, { stateDir }),
        (err) => err && err.code === 'READ_ONLY_MODE'
      );
    }

    // Disjoint writable project stays writable when no worktree lock covers it
    assert.equal(resolveReadOnlyMode({ stateDir, workspaceRoot: wsWritable }), false);
    assert.equal(resolveReadOnlyMode({ stateDir, workspaceRoot: wsReadOnly }), true);
    const rwWrite = await executeWorkspaceTool(
      'write_file',
      { path: 'ok.txt', content: 'allowed', project: 'rw' },
      { stateDir }
    );
    assert.equal(rwWrite.result.ok, true);
    assert.equal(fs.readFileSync(path.join(wsWritable, 'ok.txt'), 'utf8'), 'allowed');

    // Case 2: running readOnly task with worktree lock blocks mutations across all builtin calls
    store.completeTask(roProjTask.taskId, { ok: true, data: { text: 'done' } });
    const { task: roWtTask } = store.createTask({
      prompt: 'Inspect worktree',
      worktree: wsReadOnly,
      connector: 'builtin',
      readOnly: true,
    });
    store.markRunning(roWtTask.taskId);
    assert.equal(resolveReadOnlyMode({ stateDir, workspaceRoot: wsReadOnly }), true);
    await assert.rejects(
      () => executeWorkspaceTool('write_file', { path: 'blocked.txt', content: 'nope', project: 'rw' }, { stateDir }),
      (err) => err && err.code === 'READ_ONLY_MODE'
    );

    // Once task finishes, mutations are allowed again
    store.completeTask(roWtTask.taskId, { ok: true, data: { text: 'done' } });
    assert.equal(resolveReadOnlyMode({ stateDir, workspaceRoot: wsReadOnly }), false);
    const afterDone = await executeWorkspaceTool('write_file', { path: 'after.txt', content: 'yes', project: 'ro' }, { stateDir });
    assert.equal(afterDone.result.ok, true);
  } finally {
    cleanupDir(tmpDir);
  }
});

await test('MCP server exposes readOnly schema, rejects readOnly+createWorktree, and auto-discovers relay-defaults.json', async () => {
  const defaults = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'relay-defaults.json'), 'utf8'));
  const expectedUrl = new URL(defaults.relayUrl);
  const expectedOrigin = `http://${expectedUrl.host}`;

  const envUnset = { ...process.env, GB_NO_AUTOSTART: '1' };
  delete envUnset.GB_RELAY;
  delete envUnset.GB_PORT;

  const { code, responses, stderr } = await runMcpRpc([
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'gemini_worker_submit',
        arguments: { prompt: 'x', repo: ROOT, createWorktree: true, readOnly: true },
      },
    },
  ], envUnset);

  assert.equal(code, 0);
  assert.ok(
    stderr.includes(`-> relay ${expectedOrigin}`),
    `expected MCP stderr to auto-discover ${expectedOrigin}, got: ${stderr}`
  );

  const listResp = responses.find((r) => r.id === 1);
  const tools = listResp.result.tools;
  const submitTool = tools.find((t) => t.name === 'gemini_worker_submit');
  const followupTool = tools.find((t) => t.name === 'gemini_worker_followup');
  const statusTool = tools.find((t) => t.name === 'gemini_worker_status');

  assert.equal(submitTool.inputSchema.properties.readOnly.type, 'boolean');
  assert.equal(followupTool.inputSchema.properties.readOnly.type, 'boolean');
  assert.match(statusTool.description, /readOnly/i);

  const conflictResp = responses.find((r) => r.id === 2);
  assert.equal(conflictResp.result.isError, true);
  assert.match(conflictResp.result.content[0].text, /READ_ONLY_CONFLICT/);

  // Explicit GB_PORT overrides relay-defaults.json
  const overrideRes = await runMcpRpc(
    [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
    { ...envUnset, GB_PORT: '19876' }
  );
  assert.ok(
    overrideRes.stderr.includes('-> relay http://127.0.0.1:19876'),
    `expected GB_PORT override in stderr, got: ${overrideRes.stderr}`
  );

  // Explicit GB_RELAY overrides GB_PORT and relay-defaults.json
  const relayOverrideRes = await runMcpRpc(
    [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
    { ...envUnset, GB_PORT: '19876', GB_RELAY: 'http://127.0.0.1:19999/' }
  );
  assert.ok(
    relayOverrideRes.stderr.includes('-> relay http://127.0.0.1:19999'),
    `expected GB_RELAY override in stderr, got: ${relayOverrideRes.stderr}`
  );
});

await test('relay HTTP validates readOnly on /tasks, /workers/:id/followup, and /ask', async () => {
  const tmpDir = makeTempDir('gb-relay-ro-');
  const port = 28000 + Math.floor(Math.random() * 1000);
  const remotePort = port + 1000;
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [RELAY_SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      GB_PORT: String(port),
      GB_REMOTE_PORT: String(remotePort),
      GB_STATE_DIR: tmpDir,
      GB_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  try {
    const ready = await waitForHealth(baseUrl, 6000);
    assert.ok(ready, `relay failed to start on ${baseUrl}: ${stderr}`);

    // Invalid non-boolean readOnly rejected on /tasks and /ask
    const badTask = await fetch(`${baseUrl}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi', readOnly: 'yes' }),
    });
    assert.equal(badTask.status, 400);
    assert.equal((await badTask.json()).error.code, 'INVALID_READ_ONLY');

    const badAsk = await fetch(`${baseUrl}/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi', readOnly: 'yes' }),
    });
    assert.equal(badAsk.status, 400);
    assert.equal((await badAsk.json()).error.code, 'INVALID_READ_ONLY');

    // readOnly: true + createWorktree: true rejected with READ_ONLY_CONFLICT on /tasks and /ask
    const conflictTask = await fetch(`${baseUrl}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi', repo: ROOT, createWorktree: true, readOnly: true }),
    });
    assert.equal(conflictTask.status, 400);
    assert.equal((await conflictTask.json()).error.code, 'READ_ONLY_CONFLICT');

    const conflictAsk = await fetch(`${baseUrl}/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi', createWorktree: true, readOnly: true }),
    });
    assert.equal(conflictAsk.status, 400);
    assert.equal((await conflictAsk.json()).error.code, 'READ_ONLY_CONFLICT');

    // Valid readOnly task persists and inherits on /workers/:id/followup
    const createResp = await fetch(`${baseUrl}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'inspect only', connector: '@webcodex', projectDir: ROOT, readOnly: true }),
    });
    assert.equal(createResp.status, 202);
    const created = await createResp.json();
    assert.equal(created.data.readOnly, true);

    const taskGet = await (await fetch(`${baseUrl}/tasks/${created.data.taskId}`)).json();
    assert.equal(taskGet.data.readOnly, true);
    assert.match(taskGet.data.wrappedPrompt, /STRICT READ-ONLY/);

    const workerGet = await (await fetch(`${baseUrl}/workers/${created.data.workerId}`)).json();
    assert.equal(workerGet.data.readOnly, true);

    const followupResp = await fetch(`${baseUrl}/workers/${created.data.workerId}/followup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'follow up inspect' }),
    });
    assert.equal(followupResp.status, 202);
    const followup = await followupResp.json();
    assert.equal(followup.data.readOnly, true);

    const followupConflict = await fetch(`${baseUrl}/workers/${created.data.workerId}/followup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'bad followup', createWorktree: true }),
    });
    assert.equal(followupConflict.status, 400);
    assert.equal((await followupConflict.json()).error.code, 'READ_ONLY_CONFLICT');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    cleanupDir(tmpDir);
  }
});

console.log(`ALL ${passed} TESTS PASSED`);
