// Preloaded into every process that startCommand starts. A killed Vitest worker runs no finalizers, so without this its
// commands keep polling for days. It watches the worker and not its own parent, so a test that kills a host still proves
// that the runtime ends the host's children.
// shortcut: code that never yields starves this timer, so move the check to a worker thread if such a process leaks.
const worker = Number(process.env.SPINDLE_TEST_WORKER)

setInterval(() => {
  try {
    process.kill(worker, 0)
  } catch {
    process.kill(process.pid, "SIGKILL")
  }
}, 1000).unref()
