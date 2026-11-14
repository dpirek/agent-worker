import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { agentCard, appendWorkspaceLinks, createWorkerServer } from '../lib/worker.js';
import { createA2ATaskStore } from '../lib/a2a-store.js';

async function fixture(t, options = {}) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-worker-'));
  const env = { WORKER_WORKSPACE: workspace, WORKER_TASK_DB: ':memory:', ...options.env };
  const server = createWorkerServer({ ...options, env, onInfo: () => {} });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(workspace, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const rpc = async (method, params = {}, token, extra = {}) => {
    const response = await fetch(url + '/a2a', { method: 'POST', headers: { 'content-type': 'application/json', 'A2A-Version': '1.0', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'rpc-42', method, params }) });
    return response.json();
  };
  return { server, env, workspace, url, rpc };
}
const input = (text = 'hello', extra = {}) => ({ message: { messageId: crypto.randomUUID(), role: 'ROLE_USER', parts: [{ text }], ...extra }, configuration: { returnImmediately: true } });
async function wait(rpc, id, token, expected = ['COMPLETED', 'FAILED', 'CANCELED', 'INPUT_REQUIRED', 'AUTH_REQUIRED']) {
  for (let i = 0; i < 200; i++) {
    const { result } = await rpc('GetTask', { id }, token);
    if (expected.some(s => result.status.state === `TASK_STATE_${s}`)) return result;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Task did not reach expected state.');
}

test('discovers an accurate v1 card and ignores legacy Office registration configuration', async t => {
  const f = await fixture(t, { env: { AI_HARNESS_OFFICE_URL: 'ws://invalid', AI_HARNESS_WORKER_TOKEN: 'legacy' }, officeConnectionFactory() { assert.fail('Legacy transport started'); } });
  const card = await (await fetch(f.url + '/.well-known/agent-card.json')).json();
  assert.equal(card.supportedInterfaces[0].url, f.url + '/a2a');
  assert.equal(card.supportedInterfaces[0].protocolBinding, 'JSONRPC');
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0');
  assert.equal(card.capabilities.streaming, false);
  assert.ok(card.defaultInputModes.includes('application/octet-stream'));
  assert.ok(card.skills[0].tags.length);
  assert.equal((await f.rpc('SendStreamingMessage')).error.code, -32004);
  assert.equal((await f.rpc('GetExtendedAgentCard')).error.code, -32004);
  assert.equal((await f.rpc('CreateTaskPushNotificationConfig')).error.code, -32003);
});

test('accepts immediately, polls recoverable output, and preserves native IDs and parts', async t => {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { runTask: async () => { await ready; return 'Done'; } });
  const sent = await f.rpc('SendMessage', input());
  assert.equal(sent.id, 'rpc-42');
  assert.equal(sent.result.task.status.state, 'TASK_STATE_SUBMITTED');
  assert.ok(sent.result.task.contextId);
  release();
  const task = await wait(f.rpc, sent.result.task.id);
  assert.equal(task.status.message.role, 'ROLE_AGENT');
  assert.equal(task.status.message.taskId, task.id);
  assert.deepEqual(task.status.message.parts, [{ text: 'Done' }]);
  assert.equal((await f.rpc('SendMessage', input('continue', { taskId: task.id }))).error.code, -32004);
  assert.equal((await f.rpc('CancelTask', { id: task.id })).error.code, -32002);
  assert.equal((await f.rpc('GetTask', { id: task.id, historyLength: 0 })).result.history, undefined);
});

test('blocking SendMessage waits for completion', async t => {
  const f = await fixture(t, { runTask: async () => 'answer' });
  const params = input(); delete params.configuration;
  const { result } = await f.rpc('SendMessage', params);
  assert.equal(result.task.status.state, 'TASK_STATE_COMPLETED');
});

test('materializes all input parts and returns only changed files in a native ZIP', async t => {
  const f = await fixture(t, { runTask: async (prompt, { workspace }) => {
    assert.match(prompt, /assignment/); assert.match(prompt, /structured data/);
    assert.equal(await fs.readFile(path.join(workspace, 'src/input.txt'), 'utf8'), 'original');
    assert.deepEqual(await fs.readFile(path.join(workspace, 'image.bin')), Buffer.from([0, 1, 2]));
    await fs.writeFile(path.join(workspace, 'src/result.txt'), 'changed');
    return 'ready';
  } });
  const params = input('assignment');
  params.message.parts.push({ text: '# Input file: src/input.txt\noriginal' }, { raw: 'AAEC', filename: 'image.bin', mediaType: 'application/octet-stream' }, { data: { purpose: 'test' } });
  const { result } = await f.rpc('SendMessage', params);
  const task = await wait(f.rpc, result.task.id);
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  const artifact = task.artifacts[0];
  assert.equal(artifact.parts[0].mediaType, 'application/zip');
  const zip = Buffer.from(artifact.parts[0].raw, 'base64');
  assert.ok(zip.includes(Buffer.from('src/result.txt')));
  assert.ok(!zip.includes(Buffer.from('src/input.txt')));
  assert.ok(!zip.includes(Buffer.from('image.bin')));
  assert.deepEqual((await f.rpc('GetTask', { id: task.id })).result.artifacts, task.artifacts);
});

for (const paused of ['INPUT_REQUIRED', 'AUTH_REQUIRED']) test(`resumes ${paused} with the original context and workspace`, async t => {
  const seen = [];
  const f = await fixture(t, { runTask: async (prompt, context) => {
    seen.push(context.workspace);
    return seen.length === 1 ? { text: 'Need a reply', state: `TASK_STATE_${paused}` } : 'Resumed';
  } });
  const task = await wait(f.rpc, (await f.rpc('SendMessage', input())).result.task.id);
  assert.equal((await f.rpc('SendMessage', input('reply', { taskId: task.id, contextId: 'wrong' }))).error.code, -32602);
  const next = await f.rpc('SendMessage', input('reply', { taskId: task.id, contextId: task.contextId }));
  assert.equal(next.result.task.id, task.id);
  assert.equal((await wait(f.rpc, task.id)).status.state, 'TASK_STATE_COMPLETED');
  assert.equal(seen[0], seen[1]);
});

test('authenticates discovery and isolates task reads, continuation, cancellation, files and listing', async t => {
  const f = await fixture(t, { env: { WORKER_A2A_TOKENS: JSON.stringify({ alice: 'alice-token', bob: 'bob-token' }) },
    runTask: async () => ({ text: 'reply?', state: 'TASK_STATE_INPUT_REQUIRED' }) });
  assert.equal((await fetch(f.url + '/.well-known/agent-card.json')).status, 401);
  const sent = await f.rpc('SendMessage', input(), 'alice-token');
  const task = await wait(f.rpc, sent.result.task.id, 'alice-token');
  for (const method of ['GetTask', 'CancelTask']) assert.equal((await f.rpc(method, { id: task.id }, 'bob-token')).error.code, -32001);
  assert.equal((await f.rpc('SendMessage', input('reply', { taskId: task.id }), 'bob-token')).error.code, -32001);
  assert.equal((await f.rpc('SendMessage', input('new', { contextId: task.contextId }), 'bob-token')).error.code, -32001);
  assert.equal((await f.rpc('ListTasks', {}, 'bob-token')).result.totalSize, 0);
  assert.equal((await fetch(f.url + `/workspace/${task.id}/secret.txt`, { headers: { authorization: 'Bearer bob-token' } })).status, 400);
  const listed = (await f.rpc('ListTasks', {}, 'alice-token')).result;
  assert.equal(listed.totalSize, 1); assert.equal(listed.tasks[0].artifacts, undefined);
});

test('cancels active execution and does not publish late success', async t => {
  const f = await fixture(t, { runTask: async (_, { signal }) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return 'late success';
  } });
  const { task } = (await f.rpc('SendMessage', input())).result;
  await wait(f.rpc, task.id, undefined, ['WORKING']);
  const canceled = (await f.rpc('CancelTask', { id: task.id })).result;
  assert.equal(canceled.status.state, 'TASK_STATE_CANCELED');
  assert.equal((await f.rpc('GetTask', { id: task.id })).result.status.state, 'TASK_STATE_CANCELED');
});

test('does not claim cancellation until an uncooperative runner stops', async t => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { env: { WORKER_CANCEL_TIMEOUT_MS: '10' }, runTask: async () => { await barrier; return 'late'; } });
  const { task } = (await f.rpc('SendMessage', input())).result;
  await wait(f.rpc, task.id, undefined, ['WORKING']);
  assert.equal((await f.rpc('CancelTask', { id: task.id })).error.code, -32002);
  release();
  assert.equal((await wait(f.rpc, task.id)).status.state, 'TASK_STATE_CANCELED');
});

test('cancels queued work without starting it and isolates concurrent workspaces', async t => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const seen = [];
  const f = await fixture(t, { runTask: async (_, { workspace }) => { seen.push(workspace); await barrier; return 'done'; } });
  const first = (await f.rpc('SendMessage', input())).result.task;
  const second = (await f.rpc('SendMessage', input())).result.task;
  assert.equal((await f.rpc('CancelTask', { id: second.id })).result.status.state, 'TASK_STATE_CANCELED');
  release(); await wait(f.rpc, first.id);
  assert.equal(seen.length, 1);
  const third = (await f.rpc('SendMessage', input())).result.task;
  await wait(f.rpc, third.id);
  assert.notEqual(seen[0], seen[1]);
});

test('persists completed artifacts and marks interrupted execution failed after restart', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-restart-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { WORKER_TASK_DB: path.join(root, 'tasks.sqlite') };
  const store = createA2ATaskStore({ env });
  for (const [id, state] of [['done', 'COMPLETED'], ['running', 'WORKING'], ['paused', 'INPUT_REQUIRED']]) store.save({ owner: 'anonymous', task: {
    id, contextId: 'context', status: { state: `TASK_STATE_${state}` }, history: [], artifacts: [{ artifactId: 'a', parts: [{ text: 'retained' }] }],
  } });
  store.close();
  const f = await fixture(t, { env });
  assert.equal((await f.rpc('GetTask', { id: 'done' })).result.artifacts[0].parts[0].text, 'retained');
  assert.equal((await f.rpc('GetTask', { id: 'running' })).result.status.state, 'TASK_STATE_FAILED');
  assert.equal((await f.rpc('GetTask', { id: 'paused' })).result.status.state, 'TASK_STATE_INPUT_REQUIRED');
});

test('validates v1 requests, unsafe filenames, and protocol errors before executing', async t => {
  const f = await fixture(t, { runTask: () => assert.fail('Invalid request executed') });
  for (const parts of [[{ kind: 'text', text: 'legacy' }], [{ text: 'one', raw: 'AA==' }], [{ raw: 'invalid', filename: 'a' }],
    [{ text: '# Input file: ../outside\nunsafe' }], [{ raw: 'AA==', filename: '/absolute' }], [{ raw: 'AA==', filename: 'a/../../outside' }]]) {
    assert.equal((await f.rpc('SendMessage', input('x', { parts }))).error.code, -32602);
  }
  assert.equal((await f.rpc('SendMessage', input('x', { role: 'user' }))).error.code, -32602);
  assert.equal((await f.rpc('message/send', input())).error.code, -32601);
  assert.equal((await f.rpc('GetTask', { id: 'missing' })).error.code, -32001);
  assert.equal((await f.rpc('ListTasks', { pageSize: 101 })).error.code, -32602);
  assert.equal((await f.rpc('ListTasks', {}, undefined, { 'A2A-Version': '0.3' })).error.code, -32009);
  const malformed = await (await fetch(f.url + '/a2a', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).json();
  assert.equal(malformed.error.code, -32700); assert.equal(malformed.id, null);
});

test('Agent Card validates public URL and custom skills; workspace links remain encoded', () => {
  assert.throws(() => agentCard('https://example.com/#fragment'), /fragment/);
  assert.throws(() => agentCard('https://example.com', { WORKER_SKILLS: '[{}]' }), /requires/);
  assert.match(appendWorkspaceLinks('done', ['a b.txt'], 'https://example.com/files'), /a%20b.txt/);
});

test('client disconnection does not abort a running assignment', async t => {
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { runTask: async (_, { signal }) => { began(); await barrier; assert.equal(signal.aborted, false); return 'recovered'; } });
  const controller = new AbortController();
  const params = input(); delete params.configuration;
  const request = fetch(f.url + '/a2a', { method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'SendMessage', params }) }).catch(error => error);
  await started;
  controller.abort(); await request;
  const tasks = (await f.rpc('ListTasks')).result.tasks;
  assert.equal(tasks.length, 1);
  release();
  assert.equal((await wait(f.rpc, tasks[0].id)).status.state, 'TASK_STATE_COMPLETED');
});

test('console session protects task files and cannot authenticate A2A calls', async t => {
  const f = await fixture(t, { env: { WORKER_A2A_TOKEN: 'agent-token' }, runTask: async () => 'ok' });
  const login = await fetch(f.url + '/api/session', { method: 'POST', headers: { authorization: 'Bearer agent-token' } });
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
  assert.equal((await fetch(f.url + '/api/status', { headers: { cookie } })).status, 200);
  assert.equal((await fetch(f.url + '/a2a', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(f.url + '/api/session', { method: 'POST', headers: { authorization: 'Bearer agent-token', origin: 'https://attacker.example' } })).status, 403);
});

test('rejects input symlinks and cross-task encoded workspace traversal', async t => {
  let calls = 0;
  const f = await fixture(t, { runTask: async (_, { workspace }) => {
    calls++;
    if (calls === 1) { await fs.symlink(os.tmpdir(), path.join(workspace, 'outside')); return { text: 'resume', state: 'TASK_STATE_INPUT_REQUIRED' }; }
    assert.fail('Symlink input executed');
  } });
  const task = await wait(f.rpc, (await f.rpc('SendMessage', input())).result.task.id);
  const resumed = input('reply', { taskId: task.id, parts: [{ raw: 'AA==', filename: 'outside/file.bin' }] });
  await f.rpc('SendMessage', resumed);
  assert.equal((await wait(f.rpc, task.id)).status.state, 'TASK_STATE_FAILED');
  const response = await fetch(f.url + `/workspace/${task.id}/..%2Fother%2Fprivate.txt`);
  assert.notEqual(response.status, 200);
});
