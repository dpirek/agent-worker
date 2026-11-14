import { spawn } from "node:child_process";
import { executionEnvironment, killProcessTree } from "../process-control.js";

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { signal, timeout = 0, maxBuffer = 1024 * 1024 } = options;
    if (signal?.aborted) return reject(signal.reason);
    let stdout = '', stderr = '', failure, killTimer, timeoutTimer;
    const child = spawn(file, args, { cwd: options.cwd, env: executionEnvironment(options.env || process.env),
      detached: process.platform !== "win32", stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () => {
      killProcessTree(child, 'SIGTERM');
      killTimer ||= setTimeout(() => killProcessTree(child, 'SIGKILL'), 5000);
      killTimer.unref?.();
    };
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    if (timeout) timeoutTimer = setTimeout(() => { failure = new Error('Command timed out.'); stop(); }, timeout);
    const collect = (chunk, which) => {
      if (which === 'stdout') stdout += chunk; else stderr += chunk;
      if (Buffer.byteLength(stdout) > maxBuffer || Buffer.byteLength(stderr) > maxBuffer) {
        failure = new Error('Command output exceeded maxBuffer.');
        stdout = stdout.slice(0, maxBuffer); stderr = stderr.slice(0, maxBuffer); stop();
      }
    };
    child.stdout.on('data', chunk => collect(chunk, 'stdout'));
    child.stderr.on('data', chunk => collect(chunk, 'stderr'));
    child.once('error', error => { failure = error; });
    child.once('close', (code, processSignal) => {
      clearTimeout(killTimer); clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted || failure) killProcessTree(child, 'SIGKILL');
      const error = signal?.aborted ? signal.reason : failure || (code !== 0 ? new Error(`Command exited with ${processSignal || code}.`) : null);
      if (error) reject(Object.assign(error, { stdout, stderr, code, signal: processSignal }));
      else resolve({ stdout, stderr });
    });
  });
}
const MAX_OUTPUT = 100_000;
const MAX_CURL_BODY = 1_000_000;

// Responses API tools require JSON schemas. This helper keeps each tool
// definition compact while still requiring explicit arguments.
function objectSchema(properties, required = Object.keys(properties)) {
  return { type: "object", properties, required, additionalProperties: false };
}

export { execFileAsync, MAX_CURL_BODY, MAX_OUTPUT, objectSchema };
