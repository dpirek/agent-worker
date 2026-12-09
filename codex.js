#!/usr/bin/env node
import { killProcessTree, executionEnvironment } from "./lib/process-control.js";

import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { createWorkerServer, ensureWorkerWorkspace } from "./lib/worker.js";
import { OFFICE_MCP_INSTRUCTIONS } from "./lib/office-mcp.js";
import { createTerminalMonitor, tuiRequested } from "./lib/tui.js";
import { repositoryRunner } from './lib/repository-worker.js';

const SANDBOX_MODES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const DEFAULT_MAX_DIAGNOSTIC_BYTES = 32 * 1024;

function booleanSetting(value, fallback = false) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  if (/^(?:1|true|yes|on)$/i.test(String(value).trim())) return true;
  if (/^(?:0|false|no|off)$/i.test(String(value).trim())) return false;
  throw new Error(`Expected a boolean setting, received ${JSON.stringify(value)}.`);
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function codexArguments({ env, workspace, outputPath }) {
  const sandbox = String(env.CODEX_SANDBOX || "workspace-write").trim();
  if (!SANDBOX_MODES.has(sandbox)) {
    throw new Error(`CODEX_SANDBOX must be one of: ${[...SANDBOX_MODES].join(", ")}.`);
  }

  const args = [
    "exec",
    "--json",
    "--color", "never",
    "--skip-git-repo-check",
    "--sandbox", sandbox,
    "--config", 'approval_policy="never"',
    "--cd", workspace,
    "--output-last-message", outputPath,
  ];
  const model = String(env.CODEX_MODEL || "").trim();
  const profile = String(env.CODEX_PROFILE || "").trim();
  if (model) args.push("--model", model);
  if (profile) args.push("--profile", profile);
  if (booleanSetting(env.CODEX_EPHEMERAL, false)) args.push("--ephemeral");
  args.push("-");
  return args;
}

function appendBounded(current, chunk, limit) {
  const next = current + String(chunk);
  return next.length <= limit ? next : next.slice(next.length - limit);
}

function latestAgentMessage(jsonLines) {
  let answer = "";
  for (const line of String(jsonLines).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === "item.completed" && event.item?.type === "agent_message") {
        answer = String(event.item.text || "").trim();
      }
    } catch {
      // Codex's JSONL stream is diagnostic-only here. The output file below is
      // the authoritative final response, so an unrelated line can be ignored.
    }
  }
  return answer;
}

function createCodexRunner({
  env = process.env,
  spawnImpl = spawn,
  onInfo = console.error,
} = {}) {
  const executable = String(env.CODEX_EXECUTABLE || "codex").trim();
  if (!executable) throw new Error("CODEX_EXECUTABLE must not be empty.");
  const diagnosticLimit = positiveInteger(env.CODEX_MAX_DIAGNOSTIC_BYTES, DEFAULT_MAX_DIAGNOSTIC_BYTES);

  return async function runCodex(prompt, { workspace, signal, officeMcpServers = [], officeHttpOrigin = "" } = {}) {
    if (!workspace) throw new Error("A task workspace is required for Codex execution.");
    if (signal?.aborted) throw signal.reason || new Error("Codex execution was stopped.");

    const outputDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "agent-worker-codex-"));
    const outputPath = path.join(outputDirectory, "last-message.md");
    const args = codexArguments({ env, workspace, outputPath });
    const taskEnv = executionEnvironment(env);
    const secrets = [];
    officeMcpServers.forEach((server, index) => {
      const variable = `AGENT_WORKER_TASK_MCP_${index}`;
      taskEnv[variable] = server.headers.Authorization;
      secrets.push(server.headers.Authorization, server.headers.Authorization.replace(/^Bearer /i, ""));
      args.splice(args.length - 1, 0, "--config", `mcp_servers.${server.label}={url=${JSON.stringify(server.url)},env_http_headers={Authorization=${JSON.stringify(variable)}},enabled=true,startup_timeout_sec=30,tool_timeout_sec=30}`);
    });
    const redact = value => secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), value);
    let stderr = "";
    let stdout = "";
    let child;

    try {
      const result = await new Promise((resolve, reject) => {
        child = spawnImpl(executable, args, {
          cwd: workspace,
          env: taskEnv,
          shell: false,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        });
        let settled = false;
        let killTimer;
        const finish = (callback, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(killTimer);
          signal?.removeEventListener("abort", abort);
          callback(value);
        };
        const abort = () => {
          killProcessTree(child, "SIGTERM");
          killTimer = setTimeout(() => killProcessTree(child, "SIGKILL"), 5_000);
          killTimer.unref?.();
        };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        child.stdout.on("data", (chunk) => { stdout = appendBounded(stdout, chunk, diagnosticLimit); });
        child.stderr.on("data", (chunk) => { stderr = appendBounded(stderr, chunk, diagnosticLimit); });
        child.once("error", (error) => finish(reject, error));
        child.once("close", (code, processSignal) => { if (signal?.aborted && child.pid) killProcessTree(child, "SIGKILL"); finish(resolve, { code, processSignal }); });
        child.stdin.on("error", () => {});
        child.stdin.end(officeMcpServers.length
          ? `${OFFICE_MCP_INSTRUCTIONS}\nOffice HTTP origin: ${officeHttpOrigin}\n\n${String(prompt)}`
          : String(prompt));
      });

      if (signal?.aborted) throw signal.reason || new Error("Codex execution was stopped.");
      if (result.code !== 0) {
        const detail = stderr.trim() || `process exited with ${result.processSignal || `code ${result.code}`}`;
        throw new Error(`Codex CLI failed: ${redact(detail)}`);
      }

      let answer = "";
      try { answer = (await fsp.readFile(outputPath, "utf8")).trim(); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      answer ||= latestAgentMessage(stdout);
      if (!answer) throw new Error("Codex CLI completed without a final response.");
      return redact(answer);
    } finally {
      try { await fsp.rm(outputDirectory, { recursive: true, force: true }); } catch (error) {
        onInfo(`Unable to clean Codex response directory: ${error.message}`);
      }
    }
  };
}

function codexWorkerEnvironment(env = process.env) {
  const workerName = String(env.CODEX_WORKER_NAME || "").trim()
    || `codex-${os.hostname().replace(/[^A-Za-z0-9_-]+/g, "-")}`.slice(0, 100);
  return {
    ...env,
    WORKER_NAME: workerName,
    WORKER_DESCRIPTION: env.WORKER_DESCRIPTION || "Completes Agent Office work with the locally authenticated Codex CLI.",
    WORKER_TOOLS: env.WORKER_TOOLS || "codex_cli",
    PROVIDER_NAME: "codex-local",
    PROVIDER_URL: "local://codex-cli",
    PROVIDER_API_KEY: "",
    PROVIDER_MODEL: env.CODEX_MODEL || "local-config",
  };
}

function loadCodexWorkerEnvironment(filePath, baseEnv = process.env) {
  let fileEnv = {};
  if (fs.existsSync(filePath)) {
    fileEnv = parseEnv(fs.readFileSync(filePath, "utf8"));
  }
  // The adapter may be launched from a terminal that still has credentials for
  // another Office exported. Treat this project's .env as authoritative so it
  // registers exactly like the workers configured from the same file.
  return codexWorkerEnvironment({ ...baseEnv, ...fileEnv });
}

async function main({
  env = loadCodexWorkerEnvironment(new URL(".env", import.meta.url)),
  argv = process.argv.slice(2),
  input = process.stdin,
  output = process.stdout,
} = {}) {
  if (!String(env.AI_HARNESS_OFFICE_URL || "").trim()) throw new Error("AI_HARNESS_OFFICE_URL is required.");
  if (!String(env.AI_HARNESS_WORKER_TOKEN || "").trim()) throw new Error("AI_HARNESS_WORKER_TOKEN is required.");
  const port = Number(env.PORT || 3000);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error("PORT must be an integer between 0 and 65535.");
  }
  const host = String(env.HOST || "0.0.0.0");
  await ensureWorkerWorkspace(env);
  const useTui = tuiRequested(argv, env);
  let monitor;
  const startupLogs = [];
  const onInfo = message => {
    if (monitor) monitor.log(message);
    else if (useTui) {
      startupLogs.push(message);
      if (startupLogs.length > 200) startupLogs.shift();
    } else console.error(message);
  };
  const codexRunner = createCodexRunner({ env, onInfo });
  const runTask = env.CODEX_REPOSITORY ? repositoryRunner(codexRunner, env.CODEX_REPOSITORY) : codexRunner;
  const server = createWorkerServer({ env, runTask, onInfo });
  if (runTask.drain) {
    const shutdown = server.shutdownWorker;
    server.shutdownWorker = async () => { await shutdown(); await runTask.drain(); };
  }
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const listeningPort = typeof address === "object" && address ? address.port : port;
  const displayHost = ['0.0.0.0', '::'].includes(host) ? 'localhost' : host.includes(':') ? `[${host}]` : host;
  const url = `http://${displayHost}:${listeningPort}`;
  const message = `Local Codex agent listening on ${url}${env.CODEX_REPOSITORY ? `\nRepository: ${env.CODEX_REPOSITORY}` : ''}`;

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    monitor?.stop();
    server.close(async () => { await server.shutdownWorker?.(); process.exit(0); });
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 12_000).unref();
  };
  const restoreTerminal = () => monitor?.stop();
  const activity = event => monitor?.log(`${event.category || 'agent'} / ${event.message || ''}`);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.once('exit', restoreTerminal);
  process.on('uncaughtExceptionMonitor', restoreTerminal);
  server.once('close', () => {
    restoreTerminal();
    server.off('activity', activity);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.off('exit', restoreTerminal);
    process.off('uncaughtExceptionMonitor', restoreTerminal);
  });
  if (useTui) {
    monitor = createTerminalMonitor({ getStatus: () => server.getWorkerStatus(), onQuit: stop, address: url, input, output });
    server.on('activity', activity);
    monitor.start();
    for (const entry of startupLogs.splice(0)) monitor.log(entry);
    monitor.log(message);
  } else output.write(message + '\n');
  return server;
}

const invokedPath = process.argv[1] ? fs.realpathSync(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`codex-worker: ${error.message}`);
    process.exitCode = 1;
  });
}

export {
  codexArguments,
  codexWorkerEnvironment,
  createCodexRunner,
  latestAgentMessage,
  loadCodexWorkerEnvironment,
  main,
};
