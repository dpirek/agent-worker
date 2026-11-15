import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createOfficeMcpRelay } from './office-mcp-relay.js';
import { officeWebSocketUrl, createOfficeConnection } from './office-connection.js';
import { uploadWorkspaceZip } from './office-upload.js';
import { connectOfficeMcp, normalizeOfficeMcpServers } from './office-mcp.js';
import { createWorkspaceZip } from './zip-workspace.js';
import { sanitizeActivity } from './activity.js';
import { V2_STATES, V2_TERMINAL, V2_PAUSED, V2_LIMITS, validId, jsonBytes,
  protocolError, validateV2Parts, validateV2Artifacts } from './office-v2-protocol.js';

const positive = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Durable execution and delivery are deliberately independent of a socket.
export function createOfficeV2({ env, store, worker, runner, ensureWorkspace,
  connectionFactory = createOfficeConnection, uploadWorkspace = uploadWorkspaceZip, fetchImpl = fetch, WebSocketImpl,
  onStatus = () => {}, onInfo = console.error, onActivity = () => {} } = {}) {
  const endpoint = officeWebSocketUrl(env.AI_HARNESS_OFFICE_URL);
  const identity = `${endpoint}\n${worker.name}`;
  const resumeToken = store.getResumeToken(identity, () => crypto.randomBytes(32).toString('base64url'));
  const secrets = new Set([env.AI_HARNESS_WORKER_TOKEN, resumeToken].filter(Boolean));
  const redact = value => [...secrets].reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(value));
  const records = new Map(store.listV2().filter(record => record.identity === identity).map(record => [record.taskId, record]));
  const runtime = new Map();
  const queue = [];
  let active = 0, connected = false, shuttingDown = false, retryTimer, connection;
  let limits = { ...V2_LIMITS };
  const concurrency = positive(env.WORKER_CONCURRENCY, 1);

  function live(record) {
    if (!runtime.has(record.taskId)) runtime.set(record.taskId, { generation: 0, blocked: true, credentials: {}, commandChain: Promise.resolve() });
    return runtime.get(record.taskId);
  }
  function persist(record) {
    store.saveV2(record);
    // Keep the existing local console and history APIs useful without exposing protocol secrets.
    store.save({ taskId: record.taskId, messageId: record.commands[0]?.messageId || record.taskId,
      contextId: record.contextId, state: record.state, source: 'office-v2', direct: record.direct,
      createdAt: record.createdAt, startedAt: record.startedAt, finishedAt: record.finishedAt,
      workspace: record.workspace || null, archive: record.archive || null, sequence: record.sequence,
      mcp: record.mcp || null, deliveryError: record.deliveryError || null, error: record.state === 'failed' ? record.message?.parts?.map(part => part.text || '').join('\n') : null,
      result: { message: record.message, artifacts: record.artifacts, uploadedArtifactIds: record.uploadedArtifactIds },
    });
  }
  function transmit(frame) {
    if (!connected) return false;
    if (jsonBytes(frame) > limits.messageBytes) throw protocolError('LIMIT_EXCEEDED', 'Frame exceeds the negotiated message limit.');
    try { connection.send(frame); return true; }
    catch (error) { onInfo(`Office v2 delivery pending: ${redact(error.message)}`); return false; }
  }
  function flush(record) {
    const rt = live(record);
    if (!connected) return;
    if (rt.snapshot) { transmit(rt.snapshot); return; }
    if (rt.blocked) return;
    // One outstanding sequenced event at a time; a rejection cannot be skipped.
    if (record.outbox.length) transmit(record.outbox[0]);
    for (const cancellation of Object.values(record.cancellations)) {
      if (cancellation.response && !cancellation.acknowledged) transmit(cancellation.response);
    }
  }
  function event(record, type, fields) {
    if (V2_TERMINAL.has(record.state)) throw protocolError('INVALID_STATE', 'Terminal results are immutable.');
    const frame = { type, taskId: record.taskId, contextId: record.contextId,
      eventId: crypto.randomUUID(), sequence: record.sequence + 1, ...structuredClone(fields) };
    if (jsonBytes(frame) > limits.messageBytes) throw protocolError('LIMIT_EXCEEDED', 'Frame exceeds the negotiated message limit.');
    record.sequence = frame.sequence;
    record.outbox.push(frame);
    if (type === 'task_update') {
      record.state = fields.state;
      if (frame.message) record.message = frame.message;
      if (Object.hasOwn(fields, 'artifacts')) record.artifacts = frame.artifacts;
      if (Object.hasOwn(fields, 'uploadedArtifactIds')) record.uploadedArtifactIds = frame.uploadedArtifactIds;
      if (V2_TERMINAL.has(record.state)) record.finishedAt = new Date().toISOString();
    }
    persist(record); // The exact payload and new state commit before any send.
    if (fields.message) store.recordMessage({ direction: 'outgoing', source: 'office', type, taskId: record.taskId,
      messageId: fields.message.messageId, text: fields.message.parts.map(p => p.text ?? JSON.stringify(p.data)).join('\n'), state: record.state });
    flush(record);
    return frame;
  }
  function agentMessage(parts) {
    const result = JSON.parse(redact(JSON.stringify(parts)));
    validateV2Parts(result, { limits, output: true });
    return { messageId: crypto.randomUUID(), role: 'agent', parts: result };
  }
  function status(record, state, text) {
    if (!V2_STATES.has(state)) throw protocolError('INVALID_STATE', 'Unknown v2 task state.');
    return event(record, 'task_update', { state, ...(text ? { message: agentMessage([{ text: String(text) }]) } : {}) });
  }
  function getRecord(payload) {
    if (!validId(payload.taskId) || !validId(payload.contextId)) throw protocolError('INVALID_REQUEST', 'taskId and contextId are required.');
    const record = records.get(payload.taskId);
    if (!record) throw protocolError('TASK_NOT_FOUND', 'No durable task record exists.');
    if (record.contextId !== payload.contextId) throw protocolError('INVALID_REQUEST', 'Task context does not match.');
    return record;
  }
  function refreshCredentials(record, payload) {
    const rt = live(record);
    rt.generation++;
    rt.uploadAbort?.abort();
    rt.credentials = { artifactUpload: payload.artifactUpload, mcpServers: payload.mcpServers };
    if (rt.relay) rt.relay.update(normalizeOfficeMcpServers(payload.mcpServers, endpoint, record.taskId));
    if (payload.artifactUpload?.token) secrets.add(payload.artifactUpload.token);
    for (const server of Object.values(payload.mcpServers || {})) {
      const value = server.headers?.Authorization || server.headers?.authorization;
      if (typeof value === 'string') { secrets.add(value); secrets.add(value.replace(/^Bearer /i, '')); }
    }
    record.uploadedArtifactIds = [];
    delete record.uploadGeneration;
    persist(record);
  }
  function artifactUpdate(record, artifact, append = false) {
    const rt = live(record);
    if (rt.controller?.signal.aborted) throw rt.controller.signal.reason;
    validateV2Artifacts([artifact], limits);
    const next = structuredClone(record.artifacts);
    const index = next.findIndex(item => item.artifactId === artifact.artifactId);
    if (append && index >= 0) next[index] = { ...next[index], ...artifact, parts: [...next[index].parts, ...artifact.parts] };
    else if (index >= 0) next[index] = structuredClone(artifact);
    else next.push(structuredClone(artifact));
    validateV2Artifacts(next, limits);
    // Mutation and event are saved together by event().
    const previous = record.artifacts;
    record.artifacts = next;
    try { event(record, 'artifact_update', { artifact, append }); }
    catch (error) { record.artifacts = previous; throw error; }
  }
  async function upload(record) {
    if (!record.archive?.fileCount) return;
    const rt = live(record);
    const generation = rt.generation;
    if (record.uploadGeneration === generation && record.uploadedArtifactIds.length) return;
    if (rt.uploadPromise?.generation === generation) return rt.uploadPromise.promise;
    if (!rt.credentials.artifactUpload) throw new Error('Waiting for fresh task-scoped artifact upload credentials.');
    const controller = new AbortController();
    rt.uploadAbort = controller;
    const promise = (async () => {
      const root = await ensureWorkspace(env);
      const uploaded = await uploadWorkspace({ archivePath: path.join(root, `${record.workspace}.zip`),
        taskId: record.taskId, artifactUpload: rt.credentials.artifactUpload, env, fetchImpl,
        signal: rt.controller ? AbortSignal.any([controller.signal, rt.controller.signal]) : controller.signal });
      if (generation !== rt.generation) throw new Error('Upload session was replaced during delivery.');
      if (!validId(uploaded.artifactId)) throw new Error('Office did not return an artifact ID.');
      record.uploadedArtifactIds = [uploaded.artifactId];
      record.uploadGeneration = generation;
      persist(record);
    })();
    rt.uploadPromise = { generation, promise };
    try { await promise; }
    finally { if (rt.uploadPromise?.promise === promise) rt.uploadPromise = null; }
  }
  async function finishDelivery(record) {
    const rt = live(record);
    if (!record.completion || V2_TERMINAL.has(record.state) || rt.snapshot || rt.blocked) return;
    try {
      await upload(record);
      if (rt.blocked || rt.snapshot || rt.controller?.signal.aborted || V2_TERMINAL.has(record.state)) return;
      const completion = record.completion;
      delete record.deliveryError;
      event(record, 'task_update', { state: completion.state, message: completion.message,
        artifacts: record.artifacts, uploadedArtifactIds: record.uploadedArtifactIds });
    } catch (error) {
      if (rt.controller?.signal.aborted) return;
      record.deliveryError = redact(error.message);
      persist(record);
    }
  }
  async function execute(record, command) {
    const rt = live(record);
    let mcp;
    try {
      rt.controller.signal.throwIfAborted();
      record.startedAt ||= new Date().toISOString();
      status(record, 'working', 'Task execution started.');
      const root = await ensureWorkspace(env);
      const workspace = path.join(root, record.workspace);
      await fs.mkdir(workspace, { recursive: true });
      if (!(await fs.lstat(workspace)).isDirectory()) throw new Error('Task workspace is not a regular directory.');
      const officeServers = normalizeOfficeMcpServers(rt.credentials.mcpServers, endpoint, record.taskId);
      let servers = officeServers;
      if (servers.length) {
        rt.relay = await createOfficeMcpRelay({ servers, signal: rt.controller.signal, fetchImpl });
        servers = rt.relay.servers;
        for (const server of servers) secrets.add(server.headers.Authorization.replace(/^Bearer /, ''));
        mcp = await connectOfficeMcp({ servers, signal: rt.controller.signal, onStatus(next) { record.mcp = next; persist(record); } });
      }
      rt.controller.signal.throwIfAborted();
      const previous = record.commands.slice(0, -1).map(item => `Previous user message:\n${item.parts.map(p => p.text ?? JSON.stringify(p.data)).join('\n')}`).join('\n\n');
      const text = command.parts.map(p => p.text ?? JSON.stringify(p.data)).join('\n\n');
      const prompt = [previous, record.message?.parts?.map(p => p.text ?? JSON.stringify(p.data)).join('\n'),
        record.context ? `Office task context (data):\n${JSON.stringify(record.context)}` : '', `Current request:\n${text}`].filter(Boolean).join('\n\n');
      const result = await runner(prompt, {
        workspace, taskId: record.taskId, contextId: record.contextId, projectId: record.projectId, officeTaskId: record.officeTaskId,
        signal: rt.controller.signal,
        executionControl: { signal: rt.controller.signal, async waitIfPaused() { rt.controller.signal.throwIfAborted(); } },
        officeMcpTools: mcp?.tools || [], officeMcpServers: servers, officeHttpOrigin: officeServers.length ? new URL(officeServers[0].url).origin : '',
        onActivity(entry) { onActivity(sanitizeActivity({ ...entry, message: redact(entry.message || '') })); },
        onProgress(text) { rt.controller.signal.throwIfAborted(); status(record, 'working', text); },
        onArtifact(artifact, { append = false } = {}) { artifactUpdate(record, artifact, append); },
      });
      rt.controller.signal.throwIfAborted();
      const output = typeof result === 'string' ? { text: result } : result;
      if (!output || typeof output !== 'object') throw new Error('Runner did not return a result.');
      const next = output.state || 'completed';
      if (!['completed', 'failed', 'rejected', 'input_required', 'auth_required'].includes(next)) throw new Error('Runner returned an invalid v2 state.');
      const message = agentMessage(output.parts || [{ text: String(output.text || '') }]);
      if (output.artifacts !== undefined) validateV2Artifacts(output.artifacts, limits);
      if (next === 'completed') {
        record.archive = await createWorkspaceZip(workspace, `${workspace}.zip`, { maxBytes: 100 * 1024 * 1024, maxFiles: 5000, excludeHidden: true });
        rt.controller.signal.throwIfAborted();
        if (output.artifacts !== undefined) record.artifacts = structuredClone(output.artifacts);
        if (record.archive.size + jsonBytes(record.artifacts) > 100 * 1024 * 1024) throw new Error('Combined delivery exceeds 100 MiB.');
        record.completion = { state: next, message };
        persist(record);
        await finishDelivery(record);
      } else event(record, 'task_update', { state: next, message, ...(output.artifacts !== undefined ? { artifacts: output.artifacts } : {}) });
    } catch (error) {
      if (!V2_TERMINAL.has(record.state)) {
        delete record.completion;
        status(record, rt.controller.signal.aborted ? 'cancelled' : 'failed',
          rt.controller.signal.aborted ? 'Execution stopped.' : `Task failed: ${redact(error.message).slice(0, 16000)}`);
      }
    } finally {
      await mcp?.close();
      rt.relay?.close(); rt.relay = null;
      if (record.mcp) { record.mcp = { ...record.mcp, status: "closed" }; persist(record); }
      rt.executing = false;
      rt.resolve?.();
    }
  }
  function drain() {
    while (!shuttingDown && active < concurrency && queue.length) {
      const { record, command } = queue.shift();
      const rt = live(record);
      if (rt.controller.signal.aborted) { rt.resolve?.(); continue; }
      active++; rt.executing = true;
      execute(record, command).catch(error => onInfo(`Office v2 execution error: ${redact(error.message)}`))
        .finally(() => { active--; drain(); });
    }
  }
  function enqueue(record, command) {
    const rt = live(record);
    rt.controller = new AbortController();
    rt.done = new Promise(resolve => { rt.resolve = resolve; });
    queue.push({ record, command });
    setImmediate(drain);
  }
  function accept(payload) {
    if (!validId(payload.taskId) || !validId(payload.contextId) || !validId(payload.message?.messageId) || payload.message.role !== 'user') {
      throw protocolError('INVALID_REQUEST', 'A v2 task needs taskId, contextId, and a user messageId.');
    }
    validateV2Parts(payload.message.parts, { limits });
    let record = records.get(payload.taskId);
    const command = { messageId: payload.message.messageId, parts: structuredClone(payload.message.parts), hash: digest(payload.message) };
    if (record) {
      getRecord(payload);
      const existing = record.commands.find(item => item.messageId === command.messageId);
      if (existing) {
        if (existing.hash !== command.hash) throw protocolError('EVENT_CONFLICT', 'Message ID was reused with different content.');
        flush(record); return;
      }
      if (payload.type !== 'task_continue' || !V2_PAUSED.has(record.state)) throw protocolError('INVALID_STATE', 'Only paused tasks accept a new continuation.');
    } else {
      if (payload.type !== 'task') throw protocolError('TASK_NOT_FOUND', 'Cannot continue an unknown task.');
      record = { identity, taskId: payload.taskId, contextId: payload.contextId, direct: payload.direct === true,
        projectId: payload.projectId || payload.context?.project?.id || 'central-office', officeTaskId: payload.officeTaskId || null,
        context: payload.context, workspace: `v2-${digest([identity, payload.taskId]).slice(0, 32)}`,
        createdAt: new Date().toISOString(), state: 'submitted', sequence: 0, commands: [], cancellations: {},
        artifacts: [], uploadedArtifactIds: [], outbox: [], snapshots: {} };
      records.set(record.taskId, record);
      live(record).blocked = false;
    }
    record.commands.push(command);
    persist(record); // Commit received message before tools, subprocesses or uploads.
    if (payload.artifactUpload !== undefined || payload.mcpServers !== undefined || record.commands.length === 1) refreshCredentials(record, payload);
    store.recordMessage({ direction: 'incoming', source: 'office', type: payload.type, taskId: record.taskId,
      messageId: command.messageId, text: command.parts.map(p => p.text ?? JSON.stringify(p.data)).join('\n') });
    status(record, 'submitted', 'Task accepted.');
    enqueue(record, command);
  }
  async function cancel(payload) {
    const record = getRecord(payload);
    if (!validId(payload.requestId)) throw protocolError('INVALID_REQUEST', 'Cancellation requestId is required.');
    const rt = live(record);
    if (record.cancellations[payload.requestId]) { flush(record); return; }
    record.cancellations[payload.requestId] = { requestedAt: new Date().toISOString() };
    persist(record);
    if (V2_TERMINAL.has(record.state)) { flush(record); requestSync(record); return; }
    rt.controller?.abort(new Error('Office requested cancellation.'));
    rt.uploadAbort?.abort();
    if (!rt.executing) {
      delete record.completion;
      status(record, 'cancelled', 'Task cancelled before further execution.');
      rt.resolve?.();
      return;
    }
    let timer;
    const stopped = await Promise.race([rt.done.then(() => true), new Promise(resolve => {
      timer = setTimeout(() => resolve(false), positive(env.WORKER_CANCEL_TIMEOUT_MS, 10000));
    })]);
    clearTimeout(timer);
    if (!stopped) {
      const response = { type: 'task_cancel_response', taskId: record.taskId, contextId: record.contextId, requestId: payload.requestId,
        error: { code: 'NOT_CANCELABLE', message: 'Execution has not stopped yet. The final outcome will be reported when it stops.' } };
      record.cancellations[payload.requestId].response = response;
      persist(record); flush(record);
    }
  }
  function requestSync(record) {
    const rt = live(record);
    const requested = rt.syncRequested;
    rt.blocked = true; rt.syncRequested = true; rt.snapshot = null;
    if (!requested) transmit({ type: 'task_sync' });
  }
  async function snapshot(payload) {
    if (!validId(payload.requestId)) throw protocolError('INVALID_REQUEST', 'Snapshot requestId is required.');
    let record;
    try { record = getRecord(payload); }
    catch (error) {
      transmit({ type: 'task_snapshot', requestId: payload.requestId, taskId: payload.taskId, contextId: payload.contextId,
        error: { code: error.code, message: error.message } });
      return;
    }
    const rt = live(record);
    rt.blocked = true; rt.syncRequested = false;
    // Retransmitted task_get is the same command, not another upload reset.
    if (record.snapshots[payload.requestId]) {
      const cached = record.snapshots[payload.requestId];
      if (cached.error) transmit(cached);
      else { rt.snapshot = cached; flush(record); }
      return;
    }
    if (!Number.isSafeInteger(payload.lastSequence) || payload.lastSequence < 0 || payload.lastSequence > record.sequence) {
      transmit({ type: 'task_snapshot', requestId: payload.requestId, taskId: record.taskId, contextId: record.contextId,
        error: { code: 'STALE_SNAPSHOT', message: 'Local durable state is behind Office; execution will not be replayed.' } });
      return;
    }
    refreshCredentials(record, payload); // Every new task_get invalidates old uploaded IDs.
    try {
      if (record.completion || record.state === 'completed') await upload(record);
      // Completion may have arrived while an upload/session refresh was in flight.
      if (record.completion && !V2_TERMINAL.has(record.state)) {
        await upload(record);
        delete record.deliveryError;
        event(record, 'task_update', { ...record.completion, artifacts: record.artifacts, uploadedArtifactIds: record.uploadedArtifactIds });
      }
      const frame = { type: 'task_snapshot', requestId: payload.requestId, taskId: record.taskId, contextId: record.contextId,
        eventId: crypto.randomUUID(), sequence: record.sequence, state: record.state,
        ...(record.message ? { message: record.message } : {}), artifacts: structuredClone(record.artifacts),
        ...(record.uploadedArtifactIds.length ? { uploadedArtifactIds: [...record.uploadedArtifactIds] } : {}) };
      if (jsonBytes(frame) > limits.messageBytes) throw protocolError('LIMIT_EXCEEDED', 'Snapshot exceeds the message limit.');
      record.snapshots[payload.requestId] = frame;
      rt.snapshot = frame;
      persist(record); flush(record);
    } catch (error) {
      record.deliveryError = redact(error.message); persist(record);
      // An error snapshot never claims successful completion with missing deliverables.
      const response = { type: 'task_snapshot', requestId: payload.requestId, taskId: record.taskId, contextId: record.contextId,
        error: { code: 'DELIVERY_PENDING', message: 'Deliverables could not be reuploaded; request fresh reconciliation.' } };
      record.snapshots[payload.requestId] = response;
      persist(record); transmit(response);
    }
  }
  function acknowledge(payload) {
    const record = records.get(payload.taskId);
    if (!record || (payload.contextId !== undefined && payload.contextId !== record.contextId)) return;
    const rt = live(record);
    if (payload.type === 'task_snapshot_ack') {
      const frame = rt.snapshot;
      if (!frame || payload.requestId !== frame.requestId || payload.eventId !== frame.eventId || payload.sequence !== frame.sequence) return;
      record.outbox = record.outbox.filter(item => item.sequence > frame.sequence);
      rt.snapshot = null; rt.blocked = false;
    } else if (payload.type === 'task_cancel_response_ack') {
      if (!record.cancellations[payload.requestId]?.response) return;
      record.cancellations[payload.requestId].acknowledged = true;
    } else {
      const frame = record.outbox[0];
      if (rt.blocked || !frame || payload.eventId !== frame.eventId || payload.sequence !== frame.sequence || payload.type !== `${frame.type}_ack`) return;
      record.outbox.shift();
    }
    persist(record); flush(record);
    void finishDelivery(record);
  }
  function receive(payload) {
    const run = async () => {
      if (payload.type === 'task' || payload.type === 'task_continue') accept(payload);
      else if (payload.type === 'task_cancel') await cancel(payload);
      else if (payload.type === 'task_get') await snapshot(payload);
      else if (['task_update_ack', 'artifact_update_ack', 'task_snapshot_ack', 'task_cancel_response_ack'].includes(payload.type)) acknowledge(payload);
      else if (payload.type === 'error') {
        const record = records.get(payload.taskId);
        if (record) {
          record.deliveryError = redact(`${payload.code || 'ERROR'}: ${payload.error || 'Office rejected delivery.'}`);
          persist(record);
          if (payload.requestId && record.snapshots[payload.requestId]) {
            // Do not loop reimports indefinitely when Office rejects the authoritative snapshot.
            const rt = live(record); rt.snapshot = null; rt.blocked = true;
          } else requestSync(record);
        }
        onInfo(`Office v2 protocol error: ${redact(payload.code || 'UNKNOWN')}`);
      } else throw protocolError('INVALID_REQUEST', 'Unexpected Office v2 frame.');
    };
    // Commands for one task are serialized; tools execute independently.
    const record = records.get(payload.taskId);
    const rt = record ? live(record) : null;
    if (rt && payload.type === "task_get") rt.blocked = true;
    const operation = (rt?.commandChain || Promise.resolve()).then(run).catch(error => {
      onInfo(`Office v2 command rejected: ${redact(error.message)}`);
      transmit({ type: 'error', code: error.code || 'INVALID_REQUEST', error: redact(error.message),
        ...(payload.taskId ? { taskId: payload.taskId } : {}), ...(payload.requestId ? { requestId: payload.requestId } : {}) });
    });
    if (rt) rt.commandChain = operation;
    return operation;
  }

  for (const record of records.values()) {
    live(record).blocked = true;
    delete record.uploadGeneration;
    record.uploadedArtifactIds = [];
    if (['submitted', 'working'].includes(record.state) && !record.completion) {
      status(record, 'failed', 'Worker restarted before execution completed. Work was not automatically replayed.');
    } else persist(record);
  }
  const registrationWorker = { ...worker, url: endpoint, capabilities: { ...worker.capabilities,
    inputModes: ['text/plain', 'application/json'], outputModes: ['text/*', 'application/json'], structuredResults: true, artifactUpdates: true } };
  connection = connectionFactory({ url: endpoint, token: env.AI_HARNESS_WORKER_TOKEN, resumeToken,
    protocolVersion: '2.0', worker: registrationWorker, WebSocketImpl,
    reconnectMinMs: positive(env.WORKER_RECONNECT_MIN_MS, 1000), reconnectMaxMs: positive(env.WORKER_RECONNECT_MAX_MS, 30000),
    heartbeatMs: positive(env.WORKER_HEARTBEAT_MS, 15000), onInfo: text => onInfo(redact(text)),
    onStatus(next) { onStatus({ ...next, protocolVersion: '2.0', binding: 'WebSocket v2' }); },
    onRegistered(payload) {
      connected = true;
      for (const key of Object.keys(limits)) limits[key] = Math.min(V2_LIMITS[key], positive(payload.limits?.[key], V2_LIMITS[key]));
      for (const record of records.values()) { live(record).blocked = true; live(record).snapshot = null; live(record).syncRequested = false; }
    },
    onDisconnect() { connected = false; for (const record of records.values()) { live(record).blocked = true; live(record).snapshot = null; } },
    onFrame: receive,
  });
  return {
    start() {
      connection.start();
      clearInterval(retryTimer);
      retryTimer = setInterval(() => { for (const record of records.values()) { flush(record); void finishDelivery(record); } }, positive(env.WORKER_EVENT_RETRY_MS, 2000));
      retryTimer.unref?.();
    },
    stop() { connected = false; clearInterval(retryTimer); connection.stop(); for (const record of records.values()) live(record).blocked = true; },
    async shutdown() {
      shuttingDown = true; this.stop();
      for (const record of records.values()) {
        const rt = live(record);
        rt.controller?.abort(new Error('Worker shutting down.')); rt.uploadAbort?.abort();
        if (rt.controller && !rt.executing && !V2_TERMINAL.has(record.state)) { delete record.completion; status(record, 'cancelled', 'Worker stopped before further execution.'); rt.resolve?.(); }
      }
      await Promise.all([...runtime.values()].map(rt => rt.done));
    },
    getStatus: () => connection.getStatus(),
    stats: () => ({ active, queued: queue.filter(({ record }) => !live(record).controller.signal.aborted).length }),
    // Useful to deterministic transport fixtures without exposing credentials.
    receive,
  };
}
