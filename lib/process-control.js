// CLI tools may launch their own subprocesses. Use a process group on POSIX so
// cancellation reaches the tools as well as the CLI parent.
export function killProcessTree(child, signal) {
  if (process.platform !== 'win32' && child.pid) {
    try { process.kill(-child.pid, signal); return; }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  child.kill(signal);
}

export function executionEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !['WORKER_A2A_TOKEN', 'WORKER_A2A_TOKENS', 'AI_HARNESS_WORKER_TOKEN'].includes(name)));
}
