import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { createWorkerServer } from '../lib/worker.js';
import { closeSocket, decodeFrames, sendJson } from '../lib/ws.js';

test('native v2 socket registers, answers control pings, delivers and reconciles a task', { timeout: 5000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v2-native-'));
  const office = http.createServer();
  const sockets = new Set();
  const received = [];
  let worker, pong = false;
  t.after(async () => {
    if (worker) { await worker.shutdownWorker(); await new Promise(resolve => worker.close(resolve)); }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => office.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });
  const completed = new Promise((resolve, reject) => {
    office.on('upgrade', (request, socket) => {
      sockets.add(socket);
      const accept = crypto.createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      let buffer = Buffer.alloc(0);
      socket.on('error', reject);
      socket.on('data', chunk => {
        try {
          const decoded = decodeFrames(Buffer.concat([buffer, chunk])); buffer = decoded.remaining;
          for (const frame of decoded.messages) {
            if (frame.type === 'pong') { pong = true; continue; }
            if (frame.type === 'close') { closeSocket(socket); continue; }
            if (frame.type !== 'text') continue;
            const payload = JSON.parse(frame.payload.toString()); received.push(payload);
            if (payload.type === 'register') {
              assert.equal(payload.protocolVersion, '2.0');
              assert.equal(payload.credentials.token, 'shared-secret');
              assert.match(payload.credentials.resumeToken, /^[A-Za-z0-9_-]{43}$/);
              sendJson(socket, { type: 'registered', connectionId: 'native-v2', protocolVersion: '2.0', resumeToken: payload.credentials.resumeToken,
                features: ['recovery', 'continuation', 'confirmedCancellation', 'contexts', 'deduplication'],
                limits: { messageBytes: 2097152, partsBytes: 262144, inlineArtifactBytes: 1048576 } });
              socket.write(Buffer.from([0x89, 0]));
              sendJson(socket, { type: 'task', taskId: 'native-task', contextId: 'native-context', direct: true,
                message: { messageId: 'native-message', role: 'user', parts: [{ text: 'Answer me' }] } });
            } else if (payload.type === 'task_update') {
              sendJson(socket, { type: 'task_update_ack', taskId: payload.taskId, eventId: payload.eventId, sequence: payload.sequence, state: payload.state });
              if (payload.state === 'completed') sendJson(socket, { type: 'task_get', taskId: payload.taskId, contextId: payload.contextId,
                requestId: 'recover-native', lastSequence: payload.sequence, lastCommandMessageId: 'native-message', uploadsReset: true });
            } else if (payload.type === 'task_snapshot') {
              assert.equal(payload.state, 'completed'); assert.deepEqual(payload.artifacts, []);
              sendJson(socket, { type: 'task_snapshot_ack', taskId: payload.taskId, requestId: payload.requestId, eventId: payload.eventId, sequence: payload.sequence });
              resolve(payload);
            }
          }
        } catch (error) { reject(error); }
      });
    });
  });
  office.listen(0, '127.0.0.1'); await once(office, 'listening');
  worker = createWorkerServer({ env: { AI_HARNESS_OFFICE_URL: `ws://127.0.0.1:${office.address().port}`, AI_HARNESS_WORKER_TOKEN: 'shared-secret',
    WORKER_TASK_DB: ':memory:', WORKER_WORKSPACE: root }, runTask: async () => 'Native response', onInfo: () => {} });
  worker.listen(0, '127.0.0.1'); await once(worker, 'listening');
  const snapshot = await completed;
  assert.equal(snapshot.message.parts[0].text, 'Native response');
  assert.equal(pong, true);
  const updates = received.filter(frame => frame.type === 'task_update');
  assert.deepEqual([...new Set(updates.map(frame => frame.sequence))], [1, 2, 3]);
  for (const frame of updates) assert.deepEqual(frame, updates.find(first => first.sequence === frame.sequence));
});
