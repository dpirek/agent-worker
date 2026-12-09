import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { officeWebSocketUrl } from './office-connection.js';

export function repositoryEnvironment({ cwd = process.cwd(), env = process.env, key, office, dataRoot } = {}) {
  let repository;
  try {
    repository = fs.realpathSync(execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch { throw new Error('Run kojomiki --codex inside an existing Git repository.'); }
  const token = String(key ?? env.AI_HARNESS_WORKER_TOKEN ?? '').trim();
  if (!token) throw new Error('--key or AI_HARNESS_WORKER_TOKEN is required.');
  let endpoint;
  try {
    const url = new URL(office ?? (env.AI_HARNESS_OFFICE_URL?.trim() || 'https://office.kojomiki.com/'));
    if (url.protocol === 'https:') url.protocol = 'wss:';
    else if (url.protocol === 'http:') url.protocol = 'ws:';
    endpoint = officeWebSocketUrl(url.href);
  } catch { throw new Error('--office or AI_HARNESS_OFFICE_URL must be a valid HTTP(S) or WS(S) Office URL without credentials or query parameters.'); }
  const id = crypto.createHash('sha256').update(repository).digest('hex').slice(0, 24);
  const directory = path.resolve(dataRoot || path.join(os.homedir(), '.local', 'share', 'agent-worker'), id);
  const relative = path.relative(repository, directory);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('Worker data directory must be outside the repository.');
  }
  return {
    ...env,
    CODEX_REPOSITORY: repository,
    CODEX_WORKER_NAME: env.CODEX_WORKER_NAME || `codex-${os.hostname()}-${path.basename(repository)}-${id.slice(0, 8)}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 100),
    AI_HARNESS_WORKER_TOKEN: token,
    AI_HARNESS_OFFICE_URL: endpoint,
    WORKER_WORKSPACE: path.join(directory, 'tasks'),
    WORKER_TASK_DB: path.join(directory, 'tasks.sqlite'),
    WORKER_CONCURRENCY: '1',
    WORKER_DIRECT_MESSAGE_CONCURRENCY: '1',
    HOST: env.HOST || '127.0.0.1',
    PORT: env.PORT || '0',
  };
}

export function lockRepository(env) {
  const directory = path.dirname(env.WORKER_TASK_DB);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = path.join(directory, 'worker.lock');
  let fd;
  try { fd = fs.openSync(lock, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`A worker already owns this repository. If it crashed, confirm it has stopped before removing ${lock}.`);
  }
  fs.closeSync(fd);
  const release = () => {
    process.off('exit', release);
    fs.rmSync(lock, { force: true });
  };
  process.once('exit', release);
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, repository: env.CODEX_REPOSITORY }));
    const status = execFileSync('git', ['-C', env.CODEX_REPOSITORY, 'status', '--porcelain=v1', '-z'], { maxBuffer: 16 * 1024 * 1024 });
    fs.writeFileSync(path.join(directory, 'initial-status'), status, { mode: 0o600 });
  } catch (error) { release(); throw error; }
  return release;
}

// One queue covers Office tasks and direct messages, which otherwise have separate queues.
// Task workspaces remain artifact-only; the checkout is never served or archived.
export function repositoryRunner(run, repository) {
  let pending = Promise.resolve();
  const runner = (prompt, options = {}) => {
    const next = pending.then(async () => {
      options.signal?.throwIfAborted();
      const answer = await run(`${prompt}\n\nWork in the existing repository. Preserve unrelated local changes. Do not automatically commit, reset, stash, or switch branches.`, { ...options, workspace: repository });
      if (options.workspace) await fs.promises.writeFile(path.join(options.workspace, 'output.md'), answer, 'utf8');
      return answer;
    });
    pending = next.catch(() => {});
    return next;
  };
  runner.drain = () => pending;
  return runner;
}
