import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { repositoryEnvironment, lockRepository, repositoryRunner } from '../lib/repository-worker.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'repository-worker-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'nested'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  return { root, repo: await fs.realpath(repo) };
}

test('repository configuration resolves Git root, isolates storage, and maps Office URL', async t => {
  const { root, repo } = await fixture(t);
  const env = repositoryEnvironment({ cwd: path.join(repo, 'nested'), env: { WORKER_WORKSPACE: repo, WORKER_TASK_DB: 'bad', WORKER_CONCURRENCY: '8' }, key: 'secret', office: 'https://office.example.com', dataRoot: path.join(root, 'data') });
  assert.equal(env.CODEX_REPOSITORY, repo);
  assert.equal(env.AI_HARNESS_OFFICE_URL, 'wss://office.example.com/ws/workers');
  assert.equal(env.AI_HARNESS_WORKER_TOKEN, 'secret');
  const defaults = { cwd: repo, key: 'secret', dataRoot: path.join(root, 'data') };
  assert.equal(repositoryEnvironment({ ...defaults, env: {} }).AI_HARNESS_OFFICE_URL, 'wss://office.kojomiki.com/ws/workers');
  assert.equal(repositoryEnvironment({ ...defaults, env: { AI_HARNESS_OFFICE_URL: '  ' } }).AI_HARNESS_OFFICE_URL, 'wss://office.kojomiki.com/ws/workers');
  assert.equal(repositoryEnvironment({ ...defaults, env: { AI_HARNESS_OFFICE_URL: 'https://custom.example' } }).AI_HARNESS_OFFICE_URL, 'wss://custom.example/ws/workers');
  assert.equal(repositoryEnvironment({ ...defaults, env: { AI_HARNESS_OFFICE_URL: 'https://custom.example' }, office: 'https://explicit.example' }).AI_HARNESS_OFFICE_URL, 'wss://explicit.example/ws/workers');
  assert.equal(env.WORKER_CONCURRENCY, '1');
  assert.equal(env.HOST, '127.0.0.1');
  assert.equal(env.PORT, '0');
  assert.ok(env.WORKER_TASK_DB.startsWith(path.join(root, 'data')));
  assert.throws(() => repositoryEnvironment({ cwd: root, key: 'x', office: 'https://example.com' }), /Git repository/);
  assert.throws(() => repositoryEnvironment({ cwd: repo, env: {}, office: 'https://example.com' }), /--key/);
  assert.throws(() => repositoryEnvironment({ cwd: repo, key: 'x', office: 'https://user:secret@example.com' }), /without credentials/);
  assert.throws(() => repositoryEnvironment({ cwd: repo, key: 'x', office: 'https://example.com', dataRoot: repo }), /outside/);
});

test('repository lock excludes a second worker and preserves dirty checkout', async t => {
  const { root, repo } = await fixture(t);
  await fs.writeFile(path.join(repo, 'local.txt'), 'local edits');
  const env = repositoryEnvironment({ cwd: repo, env: { AI_HARNESS_WORKER_TOKEN: 'x', AI_HARNESS_OFFICE_URL: 'ws://example.com/custom' }, dataRoot: path.join(root, 'data') });
  const release = lockRepository(env);
  try {
    assert.throws(() => lockRepository(env), /already owns/);
    assert.match(await fs.readFile(path.join(path.dirname(env.WORKER_TASK_DB), 'initial-status'), 'utf8'), /local.txt/);
    assert.equal(await fs.readFile(path.join(repo, 'local.txt'), 'utf8'), 'local edits');
  } finally { release(); }
  lockRepository(env)();
});

test('shared runner serializes requests, skips cancelled requests, and only writes responses to artifacts', async t => {
  const { root, repo } = await fixture(t);
  const artifacts = path.join(root, 'artifacts');
  await fs.mkdir(artifacts);
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const calls = [];
  const runner = repositoryRunner(async (prompt, options) => {
    calls.push(prompt.split('\n')[0]);
    assert.equal(options.workspace, repo);
    if (calls.length === 1) await gate;
    await fs.writeFile(path.join(options.workspace, 'edited.txt'), 'change');
    return 'Task complete';
  }, repo);
  const first = runner('task', { workspace: artifacts });
  const controller = new AbortController();
  const cancelled = runner('cancelled', { workspace: artifacts, signal: controller.signal });
  const rejected = assert.rejects(cancelled, /cancelled/);
  const direct = runner('direct', { workspace: artifacts });
  controller.abort(new Error('cancelled'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['task']);
  unblock();
  await Promise.all([first, rejected, direct, runner.drain()]);
  assert.deepEqual(calls, ['task', 'direct']);
  assert.equal(await fs.readFile(path.join(repo, 'edited.txt'), 'utf8'), 'change');
  assert.deepEqual(await fs.readdir(artifacts), ['output.md']);
  await assert.rejects(fs.access(path.join(repo, 'output.md')));
});
