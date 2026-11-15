import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createCodexRunner } from '../codex.js';
import { createClaudeRunner } from '../claude.js';
import { createOfficeV2 } from '../lib/office-v2.js';
import { createTaskStore } from '../lib/task-store.js';
import { ensureWorkerWorkspace } from '../lib/worker.js';
import { execFileAsync } from '../lib/tools/shared.js';

for (const adapter of ['codex', 'claude']) test(`${adapter} completes v2 work through the shared durable manager`, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v2-cli-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const executable = path.join(root, 'cli.mjs');
  await fs.writeFile(executable, `#!${process.execPath}
import fs from 'node:fs';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
if (process.env.AI_HARNESS_WORKER_TOKEN) throw new Error('Shared credential leaked');
if (!prompt.includes('Implement')) throw new Error('Missing prompt');
fs.writeFileSync('result.txt', 'created');
const index = process.argv.indexOf('--output-last-message');
if (index >= 0) fs.writeFileSync(process.argv[index + 1], 'CLI finished');
else process.stdout.write(JSON.stringify({ result: 'CLI finished' }));
`, { mode: 0o700 });
  const env = { ...process.env, WORKER_WORKSPACE: path.join(root, 'work'), WORKER_TASK_DB: ':memory:',
    AI_HARNESS_OFFICE_URL: 'ws://office.example', AI_HARNESS_WORKER_TOKEN: 'shared-secret',
    CODEX_EXECUTABLE: executable, CLAUDE_EXECUTABLE: executable };
  const runner = adapter === 'codex' ? createCodexRunner({ env }) : createClaudeRunner({ env });
  const store = createTaskStore({ env });
  let hooks;
  const sent = [];
  const manager = createOfficeV2({ env, store, worker: { name: adapter, capabilities: {} }, runner, ensureWorkspace: ensureWorkerWorkspace,
    uploadWorkspace: async ({ archivePath, artifactUpload }) => {
      assert.equal(artifactUpload.token, 'task-secret');
      assert.ok((await fs.readFile(archivePath)).includes(Buffer.from('result.txt')));
      return { artifactId: 'artifact-result' };
    }, connectionFactory(options) { hooks = options; return { start() { options.onRegistered({ protocolVersion: '2.0' }); }, stop() {}, getStatus() {},
      send(frame) { sent.push(frame); queueMicrotask(() => options.onFrame({ type: `${frame.type}_ack`, taskId: frame.taskId, sequence: frame.sequence, eventId: frame.eventId })); } }; } });
  t.after(async () => { await manager.shutdown(); store.close(); });
  manager.start();
  await hooks.onFrame({ type: 'task', taskId: 'task-1', contextId: 'context-1', artifactUpload: { token: 'task-secret' },
    message: { messageId: 'message-1', role: 'user', parts: [{ text: 'Implement the change.' }] } });
  for (let i = 0; i < 300 && !sent.some(frame => frame.state === 'completed'); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const completed = sent.find(frame => frame.state === 'completed');
  assert.ok(completed, JSON.stringify(sent));
  assert.equal(completed.message.parts[0].text, 'CLI finished');
  assert.deepEqual(completed.uploadedArtifactIds, ['artifact-result']);
});

test('command cancellation stops execution and excludes shared registration credentials', async () => {
  const controller = new AbortController();
  const promise = execFileAsync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal: controller.signal });
  controller.abort(new Error('Stopped by Office'));
  await assert.rejects(promise, /Stopped by Office/);
  const result = await execFileAsync(process.execPath, ['-e', 'console.log(process.env.AI_HARNESS_WORKER_TOKEN || "absent")'], {
    env: { ...process.env, AI_HARNESS_WORKER_TOKEN: 'secret' },
  });
  assert.equal(result.stdout.trim(), 'absent');
});
