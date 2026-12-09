#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { main as startCodex, codexWorkerEnvironment } from '../codex.js';
import { repositoryEnvironment, lockRepository } from '../lib/repository-worker.js';

export async function main(argv = process.argv.slice(2), { env = process.env, cwd = process.cwd(), start = startCodex } = {}) {
  const { values } = parseArgs({ args: argv, options: {
    codex: { type: 'boolean', default: true }, key: { type: 'string' }, office: { type: 'string' },
    tui: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) {
    console.log('Usage: kojomiki [--codex] [--key TOKEN] [--office URL] [--tui]\n\nRuns Codex (the default worker) in the current Git repository.\nCredentials default to AI_HARNESS_WORKER_TOKEN and AI_HARNESS_OFFICE_URL.\nOffice defaults to https://office.kojomiki.com/ when no URL is configured.\nRuntime data is stored under ~/.local/share/agent-worker, outside the checkout.');
    return;
  }
  const configured = codexWorkerEnvironment(repositoryEnvironment({ cwd, env, key: values.key, office: values.office }));
  const release = lockRepository(configured);
  try {
    const server = await start({ env: configured, argv: values.tui ? ['--tui'] : [] });
    server.once('close', () => { void Promise.resolve(server.shutdownWorker?.()).finally(release); });
    return server;
  } catch (error) { release(); throw error; }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`kojomiki: ${error.message}`); process.exitCode = 1; });
}
