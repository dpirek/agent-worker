export function killProcessTree(child, signal) {
  if (process.platform !== 'win32' && child.pid) {
    try { process.kill(-child.pid, signal); return; }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  child.kill(signal);
}

export function executionEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !['AI_HARNESS_WORKER_TOKEN', 'WORKER_RESUME_TOKEN', 'WORKER_A2A_TOKEN', 'WORKER_A2A_TOKENS'].includes(name)));
}
