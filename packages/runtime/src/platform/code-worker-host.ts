import { MessageChannel, Worker } from "node:worker_threads"
import type { MessagePort } from "node:worker_threads"
import { decodeReply } from "#runtime/execution/code-marshal.ts"
import {
  MAX_ACTIVE_WORKERS,
  QUARANTINE_HARD_KILL_MS,
  SETTLE_FENCE_MS,
  WARM_POOL_SIZE,
} from "#runtime/execution/code-protocol.ts"
import type { CodeWorkerPool, HostMessage, RunReply, WorkerMessage } from "#runtime/execution/code-protocol.ts"

// Code execution design note rule 3: under the spindle-source condition this resolves to the TypeScript source, which a
// Worker loads only with that condition. A built package resolves to dist, whose Worker needs no flags.
const entry = new URL(import.meta.resolve("#runtime/platform/code-worker.ts"))
const execArgvFor = (script: URL) => (script.pathname.endsWith(".ts") ? ["--conditions=spindle-source"] : [])

const LOST: RunReply = { status: "error", error: { name: "Error", message: "Sandbox worker exited unexpectedly" } }
const FENCED: RunReply = { status: "terminated", error: { name: "TerminatedError", message: "Execution terminated" } }

interface Running {
  // Cleared once the run has its reply, so a Worker that unwinds after its fence answers no one.
  done: ((reply: RunReply) => void) | undefined
  readonly receive: ((message: WorkerMessage) => void) | undefined
  readonly ctrl: Int32Array
  // Rule 16: the run's own channel, closed once its Worker is released or gone.
  readonly port: MessagePort
  readonly freed: () => void
  fence?: ReturnType<typeof setTimeout>
  kill?: ReturnType<typeof setTimeout>
}

// Rules 3, 8, and 20: one supervisor's Workers. faults replaces the script of the first Workers spawned, a seam that
// lets a test start a Worker that never cooperates or that crashes.
export const codeWorkerPool = (faults: readonly URL[] = []): CodeWorkerPool => {
  const scripts = [...faults]
  const workers = new Set<Worker>()
  const idle: Worker[] = []
  const running = new Map<Worker, Running>()
  // A released Worker on its way out, and what its last run waits on.
  const exiting = new Map<Worker, (() => void) | undefined>()
  // Every live Worker's exit resolver, so pool.dispose() resolves only once all Workers have exited.
  const exits = new Map<Worker, { readonly promise: Promise<void>; readonly resolve: () => void }>()
  let disposed = false

  const answer = (run: Running, reply: RunReply) => {
    const { done } = run
    run.done = undefined
    clearTimeout(run.fence)
    done?.(reply)
  }

  const release = (worker: Worker) => {
    const run = running.get(worker)
    run?.port.close()
    running.delete(worker)
    worker.unref()
    if (disposed || idle.length >= WARM_POOL_SIZE) {
      // The exit listener frees the slot once the thread is gone.
      exiting.set(worker, run?.freed)
      void worker.terminate()
    } else {
      idle.push(worker)
      run?.freed()
    }
  }

  const spawn = () => {
    const script = scripts.shift() ?? entry
    const worker = new Worker(script, { execArgv: execArgvFor(script) })
    const exit = Promise.withResolvers<undefined>()
    exits.set(worker, { promise: exit.promise, resolve: () => exit.resolve(undefined) })
    workers.add(worker)
    worker.on("error", () => {
      const run = running.get(worker)
      void worker.terminate()
      if (run) {
        answer(run, LOST)
      }
    })
    // A Worker's slot frees only when its thread has exited.
    worker.on("exit", () => {
      const run = running.get(worker)
      run?.port.close()
      running.delete(worker)
      workers.delete(worker)
      const at = idle.indexOf(worker)
      if (at !== -1) {
        idle.splice(at, 1)
      }
      exiting.get(worker)?.()
      exiting.delete(worker)
      if (run) {
        clearTimeout(run.kill)
        answer(run, LOST)
        run.freed()
      }
      exits.get(worker)?.resolve()
      exits.delete(worker)
    })
    return worker
  }

  const terminate = (worker: Worker, run: Running) => () => {
    if (run.done === undefined || run.fence !== undefined) {
      return
    }
    Atomics.store(run.ctrl, 0, 1)
    Atomics.add(run.ctrl, 1, 1)
    Atomics.notify(run.ctrl, 1)
    // The run settles even if the Worker never reaches an interrupt check. The Worker is then quarantined: out of the
    // pool, holding its slot, and killed unless it unwinds first.
    run.fence = setTimeout(() => {
      worker.unref()
      answer(run, FENCED)
    }, SETTLE_FENCE_MS).unref()
    run.kill = setTimeout(() => {
      void worker.terminate()
    }, QUARANTINE_HARD_KILL_MS).unref()
  }

  // Rule 16: every message the run sends arrives on its port in order, the reply last. A Worker that unwinds after its
  // fence still returns to the pool.
  const listen = (worker: Worker, run: Running) => (message: WorkerMessage) => {
    if (running.get(worker) !== run) {
      return
    }
    if (message.type === "done") {
      clearTimeout(run.kill)
      release(worker)
      answer(run, decodeReply(message.reply))
    } else if (run.done) {
      run.receive?.(message)
    }
  }

  // Rule 16: the uniform wake. The message is queued before the sequence moves, so a Worker that wakes finds it.
  const wake = (run: Running) => (message: HostMessage) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A MessagePort takes no target origin.
    run.port.postMessage(message)
    Atomics.add(run.ctrl, 1, 1)
    Atomics.notify(run.ctrl, 1)
  }

  return {
    start: (request, done, receive) => {
      if (disposed || workers.size - idle.length >= MAX_ACTIVE_WORKERS) {
        return undefined
      }
      const worker = idle.pop() ?? spawn()
      const ctrl = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2)
      const { port1, port2 } = new MessageChannel()
      const freed = Promise.withResolvers<undefined>()
      const run: Running = {
        done,
        receive,
        ctrl: new Int32Array(ctrl),
        port: port1,
        freed: () => freed.resolve(undefined),
      }
      running.set(worker, run)
      port1.on("message", listen(worker, run))
      // The Worker's ref keeps the process alive while the run is active; the port alone must not.
      port1.unref()
      // A run keeps the process alive until it replies, so a short command prints its result before it exits.
      worker.ref()
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Worker port takes no target origin.
      worker.postMessage({ ...request, ctrl, port: port2 }, [port2])
      return { terminate: terminate(worker, run), post: wake(run), freed: freed.promise }
    },
    active: () => workers.size - idle.length,
    size: () => workers.size,
    dispose: async () => {
      disposed = true
      const pending: Promise<void>[] = []
      for (const worker of [...workers]) {
        const exit = exits.get(worker)
        if (exit) {
          pending.push(exit.promise)
        }
        void worker.terminate()
      }
      await Promise.allSettled(pending)
    },
  }
}
