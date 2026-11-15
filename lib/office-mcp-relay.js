import crypto from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';

// Task-local indirection lets an already running CLI use refreshed Office MCP
// credentials after task_get without restarting the CLI or repeating its work.
export async function createOfficeMcpRelay({ servers, fetchImpl = fetch, signal }) {
  let targets = new Map(servers.map(server => [server.label, server]));
  const token = crypto.randomBytes(32).toString('base64url');
  const controller = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); res.end(); return; }
      const target = targets.get(req.url?.slice('/mcp/'.length));
      if (!req.url?.startsWith('/mcp/') || !target || !['GET', 'POST', 'DELETE'].includes(req.method)) { res.writeHead(404); res.end(); return; }
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) { res.writeHead(413); res.end(); return; }
        chunks.push(chunk);
      }
      const headers = { ...target.headers };
      for (const key of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
        if (req.headers[key]) headers[key] = req.headers[key];
      }
      const response = await fetchImpl(target.url, { method: req.method, headers, redirect: 'error',
        ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
        signal: AbortSignal.any([lifetime, AbortSignal.timeout(30000)]) });
      const responseHeaders = {};
      for (const key of ['content-type', 'mcp-session-id', 'mcp-protocol-version']) {
        if (response.headers.get(key)) responseHeaders[key] = response.headers.get(key);
      }
      res.writeHead(response.status, responseHeaders);
      if (response.body) {
        const stream = Readable.fromWeb(response.body);
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        stream.pipe(res);
      } else res.end();
    } catch { if (!res.headersSent) res.writeHead(502); res.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const close = () => { controller.abort(); server.closeAllConnections(); server.close(); };
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close();
  return {
    servers: servers.map(target => ({ label: target.label, url: `http://127.0.0.1:${server.address()?.port}/mcp/${target.label}`, headers: { Authorization: `Bearer ${token}` } })),
    update(next) { targets = new Map(next.map(target => [target.label, target])); },
    close() { signal?.removeEventListener('abort', close); close(); },
  };
}
