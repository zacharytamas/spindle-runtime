import { Worker } from "node:worker_threads"
import { Duration, Effect } from "effect"
import { describeCause } from "#runtime/untrusted.ts"

// M7-4b fix round 1: an ES module stays cached for the life of its thread, so each call loads the definitions in a new
// Worker and reads every edited file and every module those files import. A built package resolves the entry to dist,
// and its Worker keeps this thread's Node flags, such as a loader the definitions need. Under the spindle-source
// condition the entry resolves to TypeScript, which a Worker loads with that condition alone: a test runner's own
// conditions and preloads would change what it resolves.
const entry = new URL(import.meta.resolve("#runtime/platform/typegen-worker.ts"))
const execArgv = entry.pathname.endsWith(".ts") ? ["--conditions=spindle-source"] : undefined

export type Rendered = { readonly content: string } | { readonly failure: string }

// The first of the three events decides. A Worker delivers the messages it posted before its exit event.
const reply = (worker: Worker) =>
  Effect.callback<Rendered>((resume) => {
    const answer = (rendered: Rendered) => resume(Effect.succeed(rendered))
    worker.once("message", answer)
    worker.once("error", (cause) => answer({ failure: `the definition loader failed: ${describeCause(cause)}` }))
    worker.once("exit", (code) =>
      answer({ failure: `the definition loader exited with code ${code} before it answered` }),
    )
  })

// seconds bounds each definition file inside the Worker. totalSeconds bounds the Worker, which a definition stuck in a
// synchronous loop would otherwise hold forever. Success, failure, timeout and interruption all end the thread.
export const renderTypesInWorker = (root: string, seconds: number, totalSeconds: number) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new Worker(entry, { execArgv, workerData: { root, seconds } })),
    (worker) =>
      reply(worker).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(totalSeconds),
          orElse: () =>
            Effect.succeed({ failure: `loading the definitions exceeded the ${totalSeconds} second time limit` }),
        }),
      ),
    (worker) => Effect.promise(() => worker.terminate()),
  )
