// Preloaded into every process that startCommand starts. A killed Vitest worker runs no finalizers, so without this its
// commands keep polling for days. It watches the worker and not its own parent, so a test that kills a host still proves
// that the runtime ends the host's children.
// shortcut: code that never yields starves this timer, so move the check to a worker thread if such a process leaks.
import { readFileSync } from "node:fs"

const worker = Number(process.env.SPINDLE_TEST_WORKER)

// A Linux container's PID 1 may never collect an exited process, which then keeps its pid. process-alive.ts has the rule.
const exited = () => {
  try {
    const stat = readFileSync(`/proc/${worker}/stat`, "utf8")
    return /^[ZX]/u.test(stat.slice(stat.lastIndexOf(")") + 2))
  } catch {
    return false
  }
}

const gone = () => {
  try {
    process.kill(worker, 0)
    return exited()
  } catch {
    return true
  }
}

setInterval(() => {
  if (!gone()) {
    return
  }
  try {
    // A process that leads a group, as a command and an invocation worker do, takes the processes its tools started.
    process.kill(-process.pid, "SIGKILL")
  } catch {
    process.kill(process.pid, "SIGKILL")
  }
}, 1000).unref()
