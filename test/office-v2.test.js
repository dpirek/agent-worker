import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createOfficeV2 } from '../lib/office-v2.js';
import { createTaskStore } from '../lib/task-store.js';
import { ensureWorkerWorkspace } from '../lib/worker.js';

const features = ['recovery', 'continuation', 'confirmedCancellation', 'contexts', 'deduplication'];
const command = (id = 'task-1', text = 'Build it') => ({ type: 'task', taskId: id, contextId: 'context-1',
  message: { messageId: `message-${id}`, role: 'user', parts: [{ text }] } });
const get = (taskId = 'task-1', requestId = 'get-1', lastSequence = 0, extra = {}) => ({
  type: 'task_get', taskId, contextId: 'context-1', requestId, lastSequence, lastCommandMessageId: `message-${taskId}`, uploadsReset: true, ...extra,
});
async function until(predicate) {
  for (let i = 0; i < 300; i++) { const result = predicate(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('Timed out waiting for expected state');
}
async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'office-v2-'));
  const env = { WORKER_TASK_DB: ':memory:', WORKER_WORKSPACE: root, WORKER_NAME: 'V2 Worker',
    AI_HARNESS_OFFICE_URL: 'ws://office.example', AI_HARNESS_WORKER_TOKEN: 'shared-secret', WORKER_EVENT_RETRY_MS: '15', ...options.env };
  const store = options.store || createTaskStore({ env });
  let hooks, manager;
  const sent = [];
  const setup = () => createOfficeV2({ env, store, worker: { name: 'V2 Worker', capabilities: {} },
    runner: options.runner || (async () => 'Done'), ensureWorkspace: ensureWorkerWorkspace, onInfo: options.onInfo || (() => {}),
    uploadWorkspace: options.uploadWorkspace,
    connectionFactory(next) {
      hooks = next;
      return { start() { hooks.onRegistered({ protocolVersion: '2.0', features }); }, stop() {}, getStatus() { return { status: 'connected' }; },
        send(frame) {
          sent.push(structuredClone(frame));
          if (options.autoAck !== false && ['task_update', 'artifact_update', 'task_snapshot', 'task_cancel_response'].includes(frame.type) && !frame.error) {
            queueMicrotask(() => hooks.onFrame({ type: `${frame.type}_ack`, taskId: frame.taskId,
              eventId: frame.eventId, sequence: frame.sequence, requestId: frame.requestId }));
          }
        },
      };
    },
  });
  manager = setup(); manager.start();
  t.after(async () => { await manager.shutdown(); if (!options.store) store.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { env, store, sent, receive: frame => hooks.onFrame(frame),
    record: (id = 'task-1') => store.listV2().find(record => record.taskId === id),
    hooks: () => hooks,
    disconnect() { hooks.onDisconnect(); }, reconnect() { hooks.onRegistered({ protocolVersion: '2.0', features }); },
    async restart() { await manager.shutdown(); manager = setup(); manager.start(); },
  };
}

test('registers v2 capabilities and a durable private resume token', async t => {
  const f = await fixture(t);
  const registration = f.hooks();
  assert.equal(registration.protocolVersion, '2.0');
  assert.match(registration.resumeToken, /^[\w-]{43}$/);
  assert.equal(registration.worker.url, 'ws://office.example/ws/workers');
  assert.equal(registration.worker.capabilities.structuredResults, true);
  assert.equal(registration.worker.capabilities.artifactUpdates, true);
  await f.restart();
  assert.equal(f.hooks().resumeToken, registration.resumeToken);
});

test('persists task before execution and deduplicates repeated task messages', async t => {
  let count = 0, f;
  f = await fixture(t, { runner: async () => { count++; assert.equal(f.record().commands.length, 1); return 'Finished'; } });
  const frame = command();
  await f.receive(frame); await f.receive(frame);
  await until(() => f.record().state === 'completed');
  await f.receive(frame);
  assert.equal(count, 1);
  assert.equal(f.record().sequence, 3);
  assert.deepEqual(f.sent.filter(e => e.type === 'task_update').map(e => e.sequence), [1, 2, 3]);
  assert.equal(f.sent.at(-1).message.role, 'agent');
  assert.deepEqual(f.sent.at(-1).message.parts, [{ text: 'Finished' }]);
  assert.equal(f.sent.at(-1).state, 'completed');
  assert.equal(f.sent.some(e => e.type === 'direct_message_response'), false);
});

test('retries identical durable event bytes until the matching acknowledgement', async t => {
  const f = await fixture(t, { autoAck: false });
  await f.receive(command());
  await until(() => f.sent.length >= 3);
  assert.deepEqual(f.sent[0], f.sent[1]); assert.deepEqual(f.sent[1], f.sent[2]);
  assert.deepEqual(f.record().outbox[0], f.sent[0]);
  await f.receive({ type: 'task_update_ack', taskId: 'task-1', eventId: 'wrong', sequence: 1 });
  assert.equal(f.record().outbox[0].sequence, 1);
  await f.receive({ type: 'task_update_ack', taskId: 'task-1', eventId: f.sent[0].eventId, sequence: 1 });
  assert.equal(f.sent.at(-1).sequence, 2);
});

test('structured direct replies and incremental artifacts share one sequence', async t => {
  const f = await fixture(t, { runner: async (_, { onArtifact }) => {
    onArtifact({ artifactId: 'report', name: 'report.txt', parts: [{ text: 'first', filename: 'report.txt' }] });
    onArtifact({ artifactId: 'report', parts: [{ text: 'second', filename: 'report.txt' }] }, { append: true });
    return { parts: [{ data: { passed: 3 }, mediaType: 'application/json' }] };
  } });
  await f.receive({ ...command(), direct: true });
  await until(() => f.record().state === 'completed');
  assert.equal(f.record().direct, true);
  assert.equal(f.record().artifacts[0].parts.map(p => p.text).join(''), 'firstsecond');
  assert.deepEqual(f.record().message.parts[0].data, { passed: 3 });
  assert.deepEqual([...new Set(f.sent.filter(e => e.sequence).map(e => e.sequence))], [1, 2, 3, 4, 5]);
});

for (const pause of ['input_required', 'auth_required']) test(`continues ${pause} without a new task, sequence, or workspace`, async t => {
  let count = 0;
  const workspaces = [];
  const f = await fixture(t, { runner: async (_, { workspace }) => { workspaces.push(workspace); return ++count === 1 ? { state: pause, text: 'Reply please' } : 'Resumed'; } });
  await f.receive(command()); await until(() => f.record().state === pause);
  const continuation = { ...command(), type: 'task_continue', message: { messageId: 'reply-1', role: 'user', parts: [{ text: 'Blue' }] } };
  await f.receive(continuation); await f.receive(continuation);
  await until(() => f.record().state === 'completed');
  assert.equal(count, 2); assert.equal(workspaces[0], workspaces[1]); assert.equal(f.record().sequence, 6);
  assert.deepEqual(f.record().commands.map(c => c.messageId), ['message-task-1', 'reply-1']);
});

test('disconnection does not stop tools; recovery snapshot precedes further updates', async t => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { runner: async (_, { signal }) => { await barrier; assert.equal(signal.aborted, false); return 'Recovered'; }, autoAck: false });
  await f.receive(command()); await until(() => f.record().state === 'working');
  const before = f.sent.length;
  f.disconnect(); release(); await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.sent.length, before);
  f.reconnect(); await f.receive(get());
  const snapshot = f.sent.at(-1);
  assert.equal(snapshot.type, 'task_snapshot'); assert.equal(snapshot.state, 'completed');
  assert.deepEqual(snapshot.artifacts, []); assert.equal(snapshot.sequence, 3);
  await f.receive(get()); assert.deepEqual(f.sent.at(-1), snapshot);
  await f.receive({ type: 'task_snapshot_ack', taskId: 'task-1', requestId: snapshot.requestId, eventId: snapshot.eventId, sequence: snapshot.sequence });
  assert.deepEqual(f.record().outbox, []);
});

test('reuploads final ZIP with fresh credentials on every new task_get', async t => {
  const uploads = [];
  const f = await fixture(t, { runner: async (_, { workspace }) => { await fs.writeFile(path.join(workspace, 'result.txt'), 'data'); return 'Done'; },
    uploadWorkspace: async ({ artifactUpload }) => { uploads.push(artifactUpload.token); return { artifactId: `artifact-${uploads.length}` }; } });
  await f.receive({ ...command(), artifactUpload: { token: 'initial-secret' } });
  await until(() => f.record().state === 'completed');
  f.disconnect(); f.reconnect();
  await f.receive(get('task-1', 'get-1', 2, { artifactUpload: { token: 'fresh-secret' } }));
  assert.deepEqual(uploads, ['initial-secret', 'fresh-secret']);
  assert.deepEqual(f.sent.find(e => e.type === 'task_snapshot').uploadedArtifactIds, ['artifact-2']);
  await f.receive(get('task-1', 'get-1', 2, { artifactUpload: { token: 'fresh-secret' } }));
  assert.equal(uploads.length, 2);
  await f.receive(get('task-1', 'get-2', 3, { artifactUpload: { token: 'newer-secret' } }));
  assert.deepEqual(uploads, ['initial-secret', 'fresh-secret', 'newer-secret']);
  assert.ok(!JSON.stringify(f.record()).includes('fresh-secret'));
});

test('cancellation is confirmed only after execution stops and duplicate request IDs do not repeat it', async t => {
  let stopped = false;
  const f = await fixture(t, { runner: async (_, { signal }) => {
    await new Promise(resolve => signal.addEventListener('abort', () => { stopped = true; resolve(); }, { once: true })); return 'late success';
  } });
  await f.receive(command()); await until(() => f.record().state === 'working');
  // working is persisted before entering the runner.
  await new Promise(resolve => setTimeout(resolve, 10));
  const cancel = { type: 'task_cancel', taskId: 'task-1', contextId: 'context-1', requestId: 'cancel-1' };
  await f.receive(cancel); await f.receive(cancel);
  assert.equal(stopped, true); assert.equal(f.record().state, 'cancelled');
  assert.equal(f.sent.filter(e => e.state === 'cancelled').length, 1);
  assert.ok(!f.sent.some(e => e.state === 'completed'));
});

test('rejects cancellation while a runner is still executing, then reports actual outcome', async t => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { env: { WORKER_CANCEL_TIMEOUT_MS: '10' }, runner: async () => { await barrier; return 'late'; } });
  await f.receive(command()); await until(() => f.record().state === 'working');
  await f.receive({ type: 'task_cancel', taskId: 'task-1', contextId: 'context-1', requestId: 'cancel-1' });
  assert.equal(f.record().state, 'working');
  assert.equal(f.sent.find(e => e.type === 'task_cancel_response').error.code, 'NOT_CANCELABLE');
  release(); await until(() => f.record().state === 'cancelled');
});

test('sequence gaps request reconciliation; unknown and wrong-context snapshots never execute work', async t => {
  const f = await fixture(t);
  await f.receive(command()); await until(() => f.record().state === 'completed');
  await f.receive({ type: 'error', taskId: 'task-1', code: 'SEQUENCE_GAP', error: 'gap' });
  assert.equal(f.sent.at(-1).type, 'task_sync');
  await f.receive(get()); assert.equal(f.sent.at(-1).type, 'task_snapshot');
  await f.receive(get('unknown')); assert.equal(f.sent.at(-1).error.code, 'TASK_NOT_FOUND');
  await f.receive({ ...get(), contextId: 'wrong', requestId: 'wrong-context' }); assert.equal(f.sent.at(-1).error.code, 'INVALID_REQUEST');
  await f.receive(get('task-1', 'ahead', 999)); assert.equal(f.sent.at(-1).error.code, 'STALE_SNAPSHOT');
});

test('completed outputs and deduplication survive independent worker restart', async t => {
  let runs = 0;
  const f = await fixture(t, { runner: async () => { runs++; return { text: 'Retained', artifacts: [{ artifactId: 'json', parts: [{ data: { saved: true } }] }] }; } });
  await f.receive(command()); await until(() => f.record().state === 'completed');
  await f.restart();
  await f.receive(command()); await f.receive(get());
  assert.equal(runs, 1);
  const snapshot = f.sent.at(-1);
  assert.equal(snapshot.state, 'completed'); assert.equal(snapshot.artifacts[0].parts[0].data.saved, true);
});

test('rejects legacy/binary parts, oversize collections, conflicting commands and terminal continuation', async t => {
  const f = await fixture(t);
  for (const parts of [[{ kind: 'text', text: 'legacy' }], [{ raw: 'AA==' }], [{ text: 'x', data: {} }], [{ text: 'x'.repeat(256 * 1024) }]]) {
    await f.receive({ ...command(), message: { ...command().message, parts } });
    assert.equal(f.sent.at(-1).code, 'INVALID_PARTS');
  }
  await f.receive(command()); await until(() => f.record().state === 'completed');
  await f.receive(command('task-1', 'changed')); assert.equal(f.sent.at(-1).code, 'EVENT_CONFLICT');
  await f.receive({ ...command(), type: 'task_continue', message: { ...command().message, messageId: 'new' } });
  assert.equal(f.sent.at(-1).code, 'INVALID_STATE');
});

test('local MCP relay rotates credentials for an already running client', async t => {
  const { createOfficeMcpRelay } = await import('../lib/office-mcp-relay.js');
  const received = [];
  const target = token => ({ label: 'office_project', url: 'https://office.example/mcp/projects/project/tasks/task', headers: { Authorization: `Bearer ${token}` } });
  const relay = await createOfficeMcpRelay({ servers: [target('first')], fetchImpl: async (_, options) => {
    received.push(options.headers.Authorization); return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
  } });
  t.after(() => relay.close());
  const server = relay.servers[0];
  for (const token of ['second', 'third']) {
    relay.update([target(token)]);
    const response = await fetch(server.url, { method: 'POST', headers: server.headers, body: '{}' });
    assert.equal(response.status, 200); await response.json();
  }
  assert.deepEqual(received, ['Bearer second', 'Bearer third']);
  assert.equal((await fetch(server.url)).status, 401);
});

test('v2 is the default integration for the worker server and exposes console task history', async t => {
  const { createWorkerServer } = await import('../lib/worker.js');
  const { once } = await import('node:events');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v2-console-'));
  let hooks;
  const server = createWorkerServer({ env: { AI_HARNESS_OFFICE_URL: 'ws://office.example', AI_HARNESS_WORKER_TOKEN: 'secret',
    WORKER_TASK_DB: ':memory:', WORKER_WORKSPACE: root }, runTask: async () => 'Done', officeConnectionFactory(options) {
      hooks = options;
      return { start() { options.onRegistered({ protocolVersion: '2.0', features }); options.onStatus({ status: 'connected' }); },
        send(frame) { if (frame.eventId) queueMicrotask(() => options.onFrame({ ...frame, type: `${frame.type}_ack` })); },
        stop() {}, getStatus() { return { status: 'connected' }; } };
    }, onInfo: () => {} });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await server.shutdownWorker(); await fs.rm(root, { recursive: true, force: true }); });
  assert.equal(hooks.protocolVersion, '2.0');
  await hooks.onFrame(command());
  const url = `http://127.0.0.1:${server.address().port}`;
  let task;
  for (let i = 0; i < 100; i++) {
    task = (await (await fetch(url + '/api/tasks/task-1')).json()).task;
    if (task.state === 'completed') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(task.state, 'completed'); assert.equal(task.source, 'office-v2');
  const status = await (await fetch(url + '/api/status')).json();
  assert.equal(status.orchestration.protocolVersion, '2.0');
  assert.equal(status.orchestration.binding, 'WebSocket v2');
  assert.ok(!JSON.stringify(status).includes('resumeToken'));
});

test('crash recovery reloads durable events without replaying unfinished execution', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'v2-crash-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const env = { WORKER_TASK_DB: path.join(directory, 'tasks.sqlite') };
  const store = createTaskStore({ env });
  const initial = { identity: 'ws://office.example/ws/workers\nV2 Worker', taskId: 'task-1', contextId: 'context-1',
    state: 'working', sequence: 2, commands: [{ messageId: 'message-task-1', parts: [{ text: 'work' }], hash: 'seeded' }],
    artifacts: [], uploadedArtifactIds: [], outbox: [], snapshots: {}, cancellations: {}, workspace: 'safe-directory', createdAt: new Date().toISOString() };
  store.saveV2(initial); store.close();
  let executions = 0;
  const f = await fixture(t, { env, runner: async () => { executions++; return 'must not run'; } });
  await f.receive(get('task-1', 'recover', 2));
  assert.equal(executions, 0);
  assert.equal(f.record().state, 'failed'); assert.equal(f.record().sequence, 3);
  assert.match(f.sent.at(-1).message.parts[0].text, /not automatically replayed/);
});

test('upload/import rejection does not advance delivery or rerun the engine', async t => {
  let runs = 0, uploads = 0;
  const f = await fixture(t, { autoAck: false,
    runner: async (_, { workspace }) => { runs++; await fs.writeFile(path.join(workspace, 'result.txt'), 'result'); return 'Done'; },
    uploadWorkspace: async () => ({ artifactId: `artifact-${++uploads}` }) });
  await f.receive({ ...command(), artifactUpload: { token: 'first' } });
  await until(() => f.record().state === 'completed');
  // Office rejected completion; it has not advanced beyond the working event.
  await f.receive({ type: 'error', taskId: 'task-1', code: 'INVALID_ARTIFACT', error: 'Import failed' });
  assert.equal(f.sent.at(-1).type, 'task_sync');
  await f.receive(get('task-1', 'fresh', 2, { artifactUpload: { token: 'second' } }));
  assert.equal(runs, 1); assert.equal(uploads, 2);
  const snapshot = f.sent.at(-1);
  assert.deepEqual(snapshot.uploadedArtifactIds, ['artifact-2']);
  assert.equal(snapshot.sequence, 3);
  await f.receive({ type: 'error', taskId: 'task-1', requestId: 'fresh', code: 'INVALID_ARTIFACT', error: 'Still invalid' });
  const count = f.sent.length;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(f.sent.length, count); // A bad snapshot does not trigger an infinite reimport loop.
});

test('failure to reupload never produces a completed snapshot with missing files', async t => {
  let fail = false;
  const f = await fixture(t, { runner: async (_, { workspace }) => { await fs.writeFile(path.join(workspace, 'result.txt'), 'result'); return 'Done'; },
    uploadWorkspace: async () => { if (fail) throw new Error('Upload unavailable'); return { artifactId: 'artifact-1' }; } });
  await f.receive({ ...command(), artifactUpload: { token: 'first' } });
  await until(() => f.record().state === 'completed'); fail = true;
  f.disconnect(); f.reconnect();
  const request = get('task-1', 'upload-failure', 2, { artifactUpload: { token: 'second' } });
  await f.receive(request);
  const response = f.sent.at(-1);
  assert.equal(response.error.code, 'DELIVERY_PENDING'); assert.equal(response.state, undefined);
  fail = false;
  await f.receive(request); assert.deepEqual(f.sent.at(-1), response);
  await f.receive(get('task-1', 'retry-upload', 2, { artifactUpload: { token: 'third' } }));
  assert.equal(f.sent.at(-1).state, 'completed');
});
