import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createA2ATaskStore } from './a2a-store.js';
import { materializeParts, validateParts, workspaceSnapshot } from './a2a-files.js';
import { createWorkspaceZip } from './zip-workspace.js';
import { respondJson, serveStatic } from './response.js';
import { listWorkspace, readWorkspaceText } from './workspace-browser.js';
import { sanitizeActivity } from './activity.js';
import { testEnvironment, testRedactor } from './lab-config.js';
import { providerConfiguration } from './provider-config.js';

const state = name => `TASK_STATE_${name}`;
const active = new Set([state('SUBMITTED'), state('WORKING')]);
const interrupted = new Set([state('INPUT_REQUIRED'), state('AUTH_REQUIRED')]);
const terminal = new Set(['COMPLETED', 'FAILED', 'CANCELED', 'REJECTED'].map(state));
const allStates = new Set([...active, ...interrupted, ...terminal]);
const rpcError = (code, message) => Object.assign(new Error(message), { rpcCode: code });
const invalid = message => { throw rpcError(-32602, message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const idString = value => typeof value === 'string' && value.trim() && value.length <= 200;
const integer = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;

function historyLength(value) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) invalid('historyLength must be a nonnegative integer.');
}
function snapshot(task, length) {
  historyLength(length);
  const result = structuredClone(task);
  if (length === 0) delete result.history;
  else if (length !== undefined) result.history = result.history.slice(-length);
  return result;
}
async function readJson(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(rpcError(-32600, 'Request body too large.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw rpcError(-32700, 'Parse error.'); }
}

export function createA2AServer({ env = process.env, runTask, onInfo = console.error,
  agentCard, agentInfo, createHarnessRunner, ensureWorkerWorkspace, taskStore,
  testRunnerFactory = createHarnessRunner, publicDir = new URL('../public/', import.meta.url).pathname } = {}) {
  // Credentials identify stable principals, so a rotated token can still resume old work.
  const credentials = env.WORKER_A2A_TOKENS ? JSON.parse(env.WORKER_A2A_TOKENS) : {};
  if (!object(credentials) || Object.entries(credentials).some(([name, token]) => !idString(name) || typeof token !== 'string' || !token)) {
    throw new Error('WORKER_A2A_TOKENS must map caller names to nonempty bearer tokens.');
  }
  if (env.WORKER_A2A_TOKEN) credentials.office = env.WORKER_A2A_TOKEN;
  if (new Set(Object.values(credentials)).size !== Object.values(credentials).length) throw new Error('Each caller needs a distinct bearer token.');
  if (env.WORKER_PUBLIC_URL) agentCard(env.WORKER_PUBLIC_URL, env);
  const store = taskStore || createA2ATaskStore({ env });
  const jobs = new Map();
  const sessions = new Map();
  const pending = [];
  let running = 0, closing = false, runnerPromise;
  const concurrency = integer(env.WORKER_CONCURRENCY, 1);
  const redact = value => Object.values(credentials).reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(value));
  const persist = job => store.save(job.record);
  function message(task, text) {
    return { messageId: crypto.randomUUID(), role: 'ROLE_AGENT', contextId: task.contextId,
      taskId: task.id, parts: [{ text: redact(text) }] };
  }
  function update(job, next, text) {
    const task = job.record.task;
    task.status = { state: next, timestamp: new Date().toISOString(), ...(text ? { message: message(task, text) } : {}) };
    if (text) {
      task.history.push(task.status.message);
      store.recordMessage(job.record.owner, { createdAt: task.status.timestamp, direction: 'outgoing', source: 'a2a',
        taskId: task.id, messageId: task.status.message.messageId, text: redact(text), state: next });
    }
    persist(job);
  }
  for (const record of store.list()) {
    if (active.has(record.task.status.state)) {
      update({ record }, state('FAILED'), 'Worker restarted before execution completed; this task was not replayed.');
    }
  }
  function authenticate(req) {
    const cookie = req.headers.cookie?.match(/(?:^|;\s*)worker_session=([a-f0-9]+)/)?.[1];
    const session = sessions.get(cookie);
    if (session && session.expires > Date.now() && /^\/(?:api|workspace)\//.test(req.url) && req.url !== '/api/session') return session.owner;
    if (!Object.keys(credentials).length) return 'anonymous';
    const supplied = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    for (const [owner, token] of Object.entries(credentials)) {
      const expected = Buffer.from(token);
      if (/^Bearer\s/i.test(req.headers.authorization || '') && expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied)) return owner;
    }
    throw Object.assign(new Error('Authentication required.'), { statusCode: 401 });
  }
  function getJob(id, owner) {
    if (!idString(id)) invalid('id must be a nonempty string.');
    const record = jobs.get(id)?.record || store.get(id);
    if (!record || record.owner !== owner) throw rpcError(-32001, 'Task not found.');
    return jobs.get(id) || { record };
  }
  async function execute(job) {
    const { record, controller } = job;
    const task = record.task;
    try {
      controller.signal.throwIfAborted();
      update(job, state('WORKING'), 'Task execution started.');
      const root = await ensureWorkerWorkspace(env);
      const workspace = path.join(root, task.id);
      record.workspace = task.id;
      await fs.mkdir(workspace, { recursive: true });
      if (!(await fs.lstat(workspace)).isDirectory()) throw new Error('Task workspace is not a directory.');
      const text = await materializeParts(job.input.parts, workspace);
      const current = await workspaceSnapshot(workspace);
      record.baseline ||= current;
      for (const part of job.input.parts) {
        const name = part.text?.match(/^# Input file: ([^\r\n]+)\r?\n/)?.[1] || part.filename;
        if (name && current[name]) record.baseline[name] = current[name];
      }
      const before = record.baseline;
      persist(job);
      controller.signal.throwIfAborted();
      const taskRedact = job.testEnv ? testRedactor(job.testEnv) : redact;
      const report = event => {
        if (controller.signal.aborted) return;
        const clean = sanitizeActivity({ ...event, at: new Date().toISOString(), message: redact(taskRedact(String(event.message || ''))) });
        record.activity ||= [];
        record.activity.push(clean);
        if (record.activity.length > 100) record.activity.shift();
        server.emit('activity', clean);
      };
      runnerPromise ||= runTask ? Promise.resolve(runTask) : createHarnessRunner({ env, onInfo });
      const runner = job.testEnv ? await testRunnerFactory({ env: job.testEnv, onInfo: text => report({ message: text }) }) : await runnerPromise;
      // Replay conversational text for stateless CLI adapters, while retaining the same workspace.
      const prior = task.history.slice(0, -2).map(entry => `${entry.role}: ${entry.parts.filter(p => p.text).map(p => p.text).join('\n')}`).join('\n\n');
      const result = await runner(`${prior ? `Previous conversation:\n${prior}\n\nCurrent request:\n` : ''}${text}`, {
        workspace, signal: controller.signal, taskId: task.id, contextId: task.contextId,
        history: structuredClone(task.history), onActivity: report,
        executionControl: { signal: controller.signal, async waitIfPaused() { controller.signal.throwIfAborted(); } },
      });
      controller.signal.throwIfAborted();
      const output = typeof result === 'string' ? { text: result } : result;
      if (!object(output) || typeof output.text !== 'string') throw new Error('Runner must return text or an object with text.');
      const next = output.state || state('COMPLETED');
      if (![state('COMPLETED'), state('FAILED'), state('REJECTED'), ...interrupted].includes(next)) throw new Error('Runner returned an invalid task state.');
      const artifacts = structuredClone(output.artifacts || []);
      if (!Array.isArray(artifacts)) throw new Error('Runner artifacts must be an array.');
      for (const artifact of artifacts) {
        if (!idString(artifact.artifactId)) artifact.artifactId = crypto.randomUUID();
        validateParts(artifact.parts);
      }
      if (next === state('COMPLETED')) {
        const after = await workspaceSnapshot(workspace);
        const changed = new Set(Object.keys(after).filter(name => before[name] !== after[name]));
        if (changed.size) {
          const archivePath = `${workspace}.zip`;
          record.archive = await createWorkspaceZip(workspace, archivePath, { include: name => changed.has(name), maxBytes: 90 * 1024 * 1024, maxFiles: 5000 });
          controller.signal.throwIfAborted();
          artifacts.push({ artifactId: `workspace-${task.id}`, name: 'changes.zip', parts: [{
            raw: (await fs.readFile(archivePath)).toString('base64'), filename: 'changes.zip', mediaType: 'application/zip',
          }] });
        }
      }
      controller.signal.throwIfAborted();
      const merged = new Map(task.artifacts.map(a => [a.artifactId, a]));
      for (const artifact of artifacts) merged.set(artifact.artifactId, artifact);
      if (Buffer.byteLength(JSON.stringify([...merged.values()])) > 120 * 1024 * 1024) throw new Error('Output exceeds the delivery limit.');
      task.artifacts = [...merged.values()];
      update(job, next, taskRedact(output.text));
    } catch (error) {
      if (job.controller.signal.aborted) update(job, state('CANCELED'), 'Task canceled; execution has stopped.');
      else update(job, state('FAILED'), `Task failed: ${job.testEnv ? testRedactor(job.testEnv)(error.message) : redact(error.message)}`);
    } finally {
      delete job.testEnv;
      job.resolve();
      jobs.delete(task.id);
    }
  }
  function drain() {
    while (!closing && running < concurrency && pending.length) {
      const job = pending.shift();
      if (job.controller.signal.aborted) { job.resolve(); jobs.delete(job.record.task.id); continue; }
      running++;
      job.started = true;
      execute(job).catch(error => onInfo(`Task persistence failed: ${redact(error.message)}`)).finally(() => { running--; drain(); });
    }
  }
  function schedule(record, input, testEnv) {
    const job = { record, input, testEnv, controller: new AbortController() };
    job.done = new Promise(resolve => { job.resolve = resolve; });
    jobs.set(record.task.id, job);
    pending.push(job);
    setImmediate(drain);
    return job;
  }
  async function send(params, owner, testEnv) {
    const { message: input, configuration = {} } = params;
    if (!object(input) || !idString(input.messageId) || input.role !== 'ROLE_USER') invalid('messageId and ROLE_USER are required.');
    if (!object(configuration)) invalid('configuration must be an object.');
    if (configuration.returnImmediately !== undefined && typeof configuration.returnImmediately !== 'boolean') invalid('returnImmediately must be boolean.');
    historyLength(configuration.historyLength);
    if (configuration.pushNotificationConfig) throw rpcError(-32003, 'Push notifications are not supported.');
    if (configuration.acceptedOutputModes !== undefined && (!Array.isArray(configuration.acceptedOutputModes) ||
        (configuration.acceptedOutputModes.length > 0 && !configuration.acceptedOutputModes.some(mode => ['*/*', 'text/*', 'text/plain'].includes(mode))))) throw rpcError(-32005, 'Text output is required.');
    try { validateParts(input.parts); } catch (error) { invalid(error.message); }
    for (const key of ['taskId', 'contextId']) if (input[key] !== undefined && !idString(input[key])) invalid(`${key} must be a nonempty string.`);
    let record;
    if (input.taskId) {
      record = getJob(input.taskId, owner).record;
      if (input.contextId && input.contextId !== record.task.contextId) invalid('contextId does not match the task.');
      if (terminal.has(record.task.status.state) || active.has(record.task.status.state)) throw rpcError(-32004, 'Only interrupted tasks accept continuations.');
    } else {
      const records = store.list();
      if (input.contextId && !records.some(r => r.owner === owner && r.task.contextId === input.contextId)) throw rpcError(-32001, 'Context not found.');
      record = { owner, createdAt: new Date().toISOString(), task: {
        id: crypto.randomUUID(), contextId: input.contextId || crypto.randomUUID(),
        status: { state: state('SUBMITTED'), timestamp: new Date().toISOString() }, artifacts: [], history: [],
      } };
    }
    record.task.history.push({ ...structuredClone(input), taskId: record.task.id, contextId: record.task.contextId });
    store.recordMessage(owner, { createdAt: new Date().toISOString(), direction: 'incoming', source: 'a2a', taskId: record.task.id,
      messageId: input.messageId, text: input.parts.map(part => part.text || (part.filename ? `[File: ${part.filename}]` : JSON.stringify(part.data || part.url || ''))).join('\n') });
    update({ record }, state('SUBMITTED'));
    const initial = snapshot(record.task, configuration.historyLength);
    const job = schedule(record, structuredClone(input), testEnv);
    if (configuration.returnImmediately === true) return { task: initial };
    await job.done;
    return { task: snapshot(record.task, configuration.historyLength) };
  }
  async function cancel(id, owner) {
    const job = getJob(id, owner);
    if (terminal.has(job.record.task.status.state)) throw rpcError(-32002, 'Task is already terminal.');
    if (job.controller) {
      job.controller.abort(new Error('Task canceled.'));
      if (!job.started) { update(job, state('CANCELED'), 'Queued task canceled.'); job.resolve(); jobs.delete(id); }
      else {
        // Never claim cancellation while an uncooperative runner is still executing.
        let timer;
        const stopped = await Promise.race([job.done.then(() => true), new Promise(resolve => {
          timer = setTimeout(() => resolve(false), integer(env.WORKER_CANCEL_TIMEOUT_MS, 10000));
        })]);
        clearTimeout(timer);
        if (!stopped) throw rpcError(-32002, 'Execution has not stopped yet; query the task for its eventual state.');
      }
    } else update(job, state('CANCELED'), 'Interrupted task canceled.');
    return snapshot(job.record.task);
  }
  async function dispatch(method, params, owner) {
    if (!object(params)) invalid('params must be an object.');
    if (params.tenant) throw rpcError(-32004, 'This interface does not support tenants.');
    if (method === 'SendMessage') return send(params, owner);
    if (method === 'GetTask') return snapshot(getJob(params.id, owner).record.task, params.historyLength);
    if (method === 'CancelTask') return cancel(params.id, owner);
    if (method === 'ListTasks') {
      historyLength(params.historyLength);
      const size = params.pageSize ?? 50;
      if (!Number.isInteger(size) || size < 1 || size > 100) invalid('pageSize must be between 1 and 100.');
      if (params.status !== undefined && !allStates.has(params.status)) invalid('Unknown status.');
      if (params.includeArtifacts !== undefined && typeof params.includeArtifacts !== 'boolean') invalid('includeArtifacts must be boolean.');
      if (params.statusTimestampAfter !== undefined && !Number.isFinite(Date.parse(params.statusTimestampAfter))) invalid('Invalid statusTimestampAfter.');
      const offset = params.pageToken ? Number(params.pageToken) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) invalid('Invalid pageToken.');
      const records = store.list().filter(r => r.owner === owner && (!params.contextId || r.task.contextId === params.contextId) &&
        (!params.status || r.task.status.state === params.status) && (!params.statusTimestampAfter || Date.parse(r.task.status.timestamp) >= Date.parse(params.statusTimestampAfter)));
      return { tasks: records.slice(offset, offset + size).map(r => {
        const task = snapshot(r.task, params.historyLength);
        if (!params.includeArtifacts) delete task.artifacts;
        return task;
      }), totalSize: records.length, pageSize: size, nextPageToken: offset + size < records.length ? String(offset + size) : '' };
    }
    if (['SendStreamingMessage', 'SubscribeToTask', 'GetExtendedAgentCard'].includes(method)) throw rpcError(-32004, 'Capability not supported.');
    if (/^(Create|Get|List|Delete)TaskPushNotificationConfig(s)?$/.test(method)) throw rpcError(-32003, 'Push notifications are not supported.');
    throw rpcError(-32601, 'Method not found.');
  }
  function localTask(record) {
    const task = record.task;
    return { taskId: task.id, messageId: task.history.find(m => m.role === 'ROLE_USER')?.messageId || task.id, finishedAt: terminal.has(task.status.state) ? task.status.timestamp : null, state: task.status.state.replace('TASK_STATE_', '').toLowerCase(), createdAt: record.createdAt,
      result: { message: task.status.message }, error: task.status.state === state('FAILED') ? task.status.message?.parts[0]?.text : null,
      workspace: record.workspace, archive: record.archive, activity: record.activity || [], artifacts: task.artifacts };
  }
  function status(owner) {
    const provider = providerConfiguration(env);
    return { ok: true, agent: { name: env.WORKER_NAME || 'Coding Worker Agent' },
      provider: { name: provider.name, model: provider.model, apiKeyConfigured: Boolean(provider.apiKey) },
      orchestration: { status: 'listening', transport: 'A2A 1.0', configured: true }, execution: { taskDatabase: store.path, workspace: path.resolve(env.WORKER_WORKSPACE || '.workspace'), concurrency, maxTurns: integer(env.WORKER_MAX_TURNS, 30), tools: agentInfo(env.WORKER_PUBLIC_URL || 'http://localhost', env).capabilities.tools, systemPromptOverrides: [], officeMcp: { status: 'not_required' } },
      queue: { active: running, queued: pending.filter(job => !job.controller.signal.aborted).length },
      tasks: store.list().filter(r => !owner || r.owner === owner).slice(0, 50).map(localTask) };
  }
  const server = http.createServer(async (req, res) => {
    let rpcId = null, isRpc = false;
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const base = env.WORKER_PUBLIC_URL || url.origin;
      const endpoint = new URL(agentCard(base, env).supportedInterfaces[0].url).pathname;
      isRpc = url.pathname === endpoint;
      if (req.method === 'GET' && url.pathname === '/health') return respondJson(res, { ok: true, orchestration: 'listening' });
      if (['GET', 'HEAD'].includes(req.method) && !isRpc && !url.pathname.startsWith('/api/') &&
          !url.pathname.startsWith('/workspace/') && !url.pathname.endsWith('agent-card.json')) {
        return serveStatic(req, res, publicDir, ['/test', '/test/'].includes(url.pathname) ? '/test.html' : url.pathname);
      }
      const owner = authenticate(req);
      if (req.headers.origin && req.headers.origin !== url.origin && req.headers.origin !== new URL(base).origin &&
          req.headers.origin !== url.origin.replace(/^http:/, 'https:')) return respondJson(res, { error: 'Cross-origin requests are not allowed.' }, 403);
      if (req.method === 'GET' && ['/.well-known/agent-card.json', '/agent-card.json'].includes(url.pathname)) return respondJson(res, agentCard(base, env));
      if (isRpc) {
        if (req.method !== 'POST') return respondJson(res, { error: 'Use POST.' }, 405);
        if (!/^application\/(json|a2a\+json)(;|$)/i.test(req.headers['content-type'] || '')) return respondJson(res, { error: 'Use application/json.' }, 415);
        const body = await readJson(req, integer(env.WORKER_MAX_MESSAGE_BYTES, 32 * 1024 * 1024));
        if (!object(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' ||
            !Object.hasOwn(body, 'id') || (body.id !== null && !['string', 'number'].includes(typeof body.id))) throw rpcError(-32600, 'Invalid JSON-RPC request.');
        rpcId = body.id;
        if (req.headers['a2a-version'] && !/^1\.0(?:\.\d+)?$/.test(req.headers['a2a-version'])) throw rpcError(-32009, 'Only A2A 1.0 is supported.');
        const result = await dispatch(body.method, body.params ?? {}, owner);
        return respondJson(res, { jsonrpc: '2.0', id: rpcId, result });
      }
      if (req.method === 'POST' && url.pathname === '/api/session') {
        const key = crypto.randomBytes(32).toString('hex');
        for (const [id, session] of sessions) if (session.expires <= Date.now()) sessions.delete(id);
        sessions.set(key, { owner, expires: Date.now() + 8 * 60 * 60 * 1000 });
        res.setHeader('Set-Cookie', `worker_session=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${new URL(base).protocol === 'https:' ? '; Secure' : ''}`);
        return respondJson(res, { ok: true });
      }
      if (req.method === 'GET' && ['/api/workspace', '/api/workspace/file'].includes(url.pathname)) {
        const requested = url.searchParams.get('path') || '';
        const root = await ensureWorkerWorkspace(env);
        if (!requested) {
          const listing = await listWorkspace(root);
          listing.entries = listing.entries.filter(entry => {
            const record = store.get(entry.name.replace(/\.zip$/, ''));
            return record?.owner === owner;
          });
          return respondJson(res, listing);
        }
        const [id, ...parts] = requested.split('/');
        getJob(id, owner);
        const relative = parts.join('/');
        if (url.pathname.endsWith('/file')) return respondJson(res, await readWorkspaceText(path.join(root, id), relative));
        const listing = await listWorkspace(path.join(root, id), relative);
        listing.path = requested;
        listing.entries = listing.entries.map(entry => ({ ...entry, path: `${id}/${entry.path}` }));
        return respondJson(res, listing);
      }
      if (req.method === 'GET' && url.pathname === '/api/status') return respondJson(res, status(owner));
      if (req.method === 'GET' && url.pathname === '/api/info') return respondJson(res, agentInfo(base, env));
      if (req.method === 'GET' && url.pathname === '/api/messages') {
        const before = Number(url.searchParams.get('before') || 0), after = Number(url.searchParams.get('after') || 0);
        if (![before, after].every(value => Number.isSafeInteger(value) && value >= 0) || (before && after)) invalid('Invalid message cursor.');
        return respondJson(res, store.listMessages(owner, { before, after }));
      }
      if (req.method === 'GET' && url.pathname === '/api/test/config') {
        const provider = providerConfiguration(env);
        return respondJson(res, { envConfig: `PROVIDER_NAME=${provider.name}\nPROVIDER_MODEL=${provider.model}`, apiKeyConfigured: Boolean(provider.apiKey) });
      }
      if (req.method === 'POST' && url.pathname === '/api/test') {
        const body = await readJson(req, 100000);
        if (!idString(body.prompt) && (typeof body.prompt !== 'string' || !body.prompt.trim())) invalid('prompt is required.');
        const selected = body.envConfig !== undefined ? testEnvironment(body.envConfig, env) : undefined;
        const result = await send({ message: { messageId: crypto.randomUUID(), role: 'ROLE_USER', parts: [{ text: body.prompt }] }, configuration: { returnImmediately: true } }, owner, selected);
        return respondJson(res, { taskId: result.task.id }, 202);
      }
      if (req.method === 'POST' && url.pathname === '/api/test/cancel') {
        const body = await readJson(req, 1024);
        await cancel(body.taskId, owner);
        return respondJson(res, { ok: true });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/tasks/')) return respondJson(res, { task: localTask(getJob(decodeURIComponent(url.pathname.slice(11)), owner).record) });
      if (req.method === 'GET' && url.pathname.startsWith('/workspace/')) {
        const suffix = decodeURIComponent(url.pathname.slice(11));
        const first = suffix.split('/')[0];
        const id = first.replace(/\.zip$/, '');
        getJob(id, owner);
        const root = await ensureWorkerWorkspace(env);
        if (suffix === `${id}.zip`) return serveStatic(req, res, root, `/${id}.zip`);
        if (first !== id) throw rpcError(-32001, 'Task not found.');
        return serveStatic(req, res, path.join(root, id), '/' + suffix.split('/').slice(1).join('/'));
      }
      if (['GET', 'HEAD'].includes(req.method)) return serveStatic(req, res, publicDir, ['/test', '/test/'].includes(url.pathname) ? '/test.html' : url.pathname);
      respondJson(res, { error: 'Not found.' }, 404);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (error.statusCode === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      if (isRpc && error.statusCode !== 401) respondJson(res, { jsonrpc: '2.0', id: rpcId, error: { code: error.rpcCode || -32603, message: error.rpcCode ? error.message : 'Internal error.' } }, error.statusCode || 200);
      else respondJson(res, { error: error.rpcCode ? error.message : error.statusCode === 401 ? error.message : 'Request failed.' }, error.statusCode || 400);
    }
  });
  server.getWorkerStatus = () => status();
  server.once('close', () => {
    closing = true;
    for (const job of jobs.values()) {
      job.controller.abort(new Error('Worker shutting down.'));
      if (!job.started) { update(job, state('CANCELED'), 'Worker shut down before execution.'); job.resolve(); }
    }
    Promise.all([...jobs.values()].map(job => job.done)).finally(() => { if (!taskStore) store.close(); });
  });
  return server;
}
