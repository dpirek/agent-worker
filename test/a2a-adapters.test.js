import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { createCodexRunner } from '../codex.js';
import { createClaudeRunner } from '../claude.js';
import { createWorkerServer } from '../lib/worker.js';
import { execFileAsync } from '../lib/tools/shared.js';

for (const adapter of ['codex', 'claude']) test(`${adapter} executes native A2A input and returns file artifacts without Office credentials`, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-cli-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const executable = path.join(root, 'cli.mjs');
  await fs.writeFile(executable, `#!${process.execPath}
import fs from 'node:fs';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
if (process.env.WORKER_A2A_TOKEN) throw new Error('Transport credential leaked');
if (!prompt.includes('Implement')) throw new Error('Missing prompt');
if (fs.readFileSync('input.txt', 'utf8') !== 'supplied') throw new Error('Missing input');
fs.writeFileSync('result.txt', 'created');
const index = process.argv.indexOf('--output-last-message');
if (index >= 0) fs.writeFileSync(process.argv[index + 1], 'CLI finished');
else process.stdout.write(JSON.stringify({ result: 'CLI finished' }));
`, { mode: 0o700 });
  const env = { ...process.env, WORKER_WORKSPACE: path.join(root, 'work'), WORKER_TASK_DB: ':memory:',
    WORKER_A2A_TOKEN: 'new-agent-token', CODEX_EXECUTABLE: executable, CLAUDE_EXECUTABLE: executable };
  const runTask = adapter === 'codex' ? createCodexRunner({ env }) : createClaudeRunner({ env });
  const server = createWorkerServer({ env, runTask });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/a2a`, { method: 'POST', headers: {
    'content-type': 'application/json', authorization: 'Bearer new-agent-token',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'SendMessage', params: { message: {
    messageId: 'native-request', role: 'ROLE_USER', parts: [{ text: 'Implement the change' }, { text: '# Input file: input.txt\nsupplied' }],
  } } }) });
  const { result } = await response.json();
  assert.equal(result.task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(result.task.status.message.parts[0].text, 'CLI finished');
  const zip = Buffer.from(result.task.artifacts[0].parts[0].raw, 'base64');
  assert.ok(zip.includes(Buffer.from('result.txt')));
  assert.ok(!zip.includes(Buffer.from('input.txt')));
});

test('command execution propagates cancellation and strips service credentials', async () => {
  const controller = new AbortController();
  const running = execFileAsync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal: controller.signal });
  controller.abort(new Error('Canceled for test'));
  await assert.rejects(running, /Canceled for test/);
  const { stdout } = await execFileAsync(process.execPath, ['-e', 'console.log(process.env.WORKER_A2A_TOKEN || "absent")'], {
    env: { ...process.env, WORKER_A2A_TOKEN: 'secret' },
  });
  assert.equal(stdout.trim(), 'absent');
});
