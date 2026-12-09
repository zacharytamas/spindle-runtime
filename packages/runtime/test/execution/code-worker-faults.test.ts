import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { sleep } from "#conformance/scenarios/harness.ts"
import { lazyCodeWorker, PlatformLive } from "#platform"
import type { CodeWorkerPool, RunReply } from "#runtime/execution/code-protocol.ts"
import { spawn } from "#runtime/test/cli/processes.ts"

const request = (source: string) =>
  ({ source, language: "javascript", filename: "<runCode>", memoryLimitBytes: 8 * 1024 * 1024 }) as const

const reply = (pool: CodeWorkerPool, source: string) => {
  const done = Promise.withResolvers<RunReply>()
  const run = pool.start(request(source), done.resolve)
  expect.assert(run, "expected a free slot")
  return { run, reply: done.promise }
}

// Polls until the pool's slots are free, and returns how long that took.
const slotsFree = async (pool: CodeWorkerPool) => {
  const started = performance.now()
  while (pool.active() > 0 && performance.now() - started < 2000) {
    await sleep(5)
  }
  return performance.now() - started
}

const healthy = async (pool: CodeWorkerPool) => {
  await expect(reply(pool, "export default 6 * 7").reply).resolves.toStrictEqual({ status: "success", result: 42 })
}

describe("runCode Worker faults", () => {
  it.live("fences a Worker that ignores its interrupt at 25 ms and kills it at 250 ms", () =>
    Effect.promise(async () => {
      // The first Worker spins without ever reading its interrupt flag or its messages.
      const pool = await lazyCodeWorker([new URL("data:text/javascript,while (true) {}")])
      try {
        const { run, reply: fenced } = reply(pool, "export default 1")
        await sleep(50)
        const started = performance.now()
        run.terminate()
        run.terminate()
        await expect(fenced).resolves.toMatchObject({ status: "terminated", error: { name: "TerminatedError" } })
        const settled = performance.now() - started
        expect(settled).toBeGreaterThanOrEqual(20)
        expect(settled).toBeLessThanOrEqual(50)
        // Quarantined: the slot stays taken until the hard kill's exit.
        expect(pool.active()).toBe(1)
        const freed = settled + (await slotsFree(pool))
        expect(pool.active()).toBe(0)
        expect(freed).toBeGreaterThanOrEqual(240)
        expect(freed).toBeLessThan(1000)
        await healthy(pool)
      } finally {
        pool.dispose()
      }
    }),
  )

  for (const [fault, script] of [
    ["error", "throw new Error('worker crashed')"],
    ["exit", ""],
  ] as const) {
    it.live(`settles a run whose Worker raises ${fault} and replaces the Worker`, () =>
      Effect.promise(async () => {
        const pool = await lazyCodeWorker([new URL(`data:text/javascript,${encodeURIComponent(script)}`)])
        try {
          await expect(reply(pool, "export default 1").reply).resolves.toStrictEqual({
            status: "error",
            error: { name: "Error", message: "Sandbox worker exited unexpectedly" },
          })
          await slotsFree(pool)
          expect(pool.active()).toBe(0)
          await healthy(pool)
        } finally {
          pool.dispose()
        }
      }),
    )
  }

  // Rules 3 and 20: a running Worker alone keeps the process alive, and an idle one lets it exit.
  it.live(
    "keeps a process alive across sequential runs on one Worker and lets it exit once the Worker is idle",
    () =>
      Effect.gen(function* () {
        const child = yield* spawn(
          "",
          "--input-type=module",
          [
            "-e",
            `
        import { Worker } from "node:worker_threads"
        import { lazyCodeWorker } from "#platform"
        const refs = []
        const ref = Worker.prototype.ref
        Worker.prototype.ref = function (...args) {
          refs.push(this.threadId)
          return ref.apply(this, args)
        }
        const pool = await lazyCodeWorker()
        const run = (source, next) =>
          pool.start({ source, language: "javascript", filename: "<runCode>", memoryLimitBytes: 8388608 }, (reply) => {
            console.log(JSON.stringify(reply))
            next()
          })
        run("export default 6 * 7", () =>
          queueMicrotask(() =>
            run("export default 43", () =>
              console.log(JSON.stringify({ refs: refs.length, reused: refs.length === 2 && refs[0] === refs[1] }))
            )
          )
        )`,
          ],
          { cwd: new URL("../..", import.meta.url).pathname },
        )
        expect(yield* child.exit, child.err.join("\n")).toBe(0)
        expect(child.out).toStrictEqual([
          '{"status":"success","result":42}',
          '{"status":"success","result":43}',
          '{"refs":2,"reused":true}',
        ])
      }).pipe(Effect.timeout("8 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    10_000,
  )
})
