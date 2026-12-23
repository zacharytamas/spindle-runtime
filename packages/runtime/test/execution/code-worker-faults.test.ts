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
        // Well before the hard kill, with room for a busy machine.
        expect(settled).toBeLessThan(200)
        // Quarantined: the slot stays taken until the hard kill's exit.
        expect(pool.active()).toBe(1)
        const freed = settled + (await slotsFree(pool))
        expect(pool.active()).toBe(0)
        expect(freed).toBeGreaterThanOrEqual(240)
        expect(freed).toBeLessThan(1000)
        await healthy(pool)
      } finally {
        await pool.dispose()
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
          await pool.dispose()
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

  it.live(
    "settles stack exhaustion without a QuickJS cleanup assertion and runs again on the same Worker",
    () =>
      Effect.gen(function* () {
        const script = `
          import { Worker } from "node:worker_threads"
          import { once } from "node:events"
          const worker = new Worker(new URL(import.meta.resolve("#runtime/platform/code-worker.ts")), {
            execArgv: ["--conditions=spindle-source"],
          })
          try {
            for (const source of ["function recurse(n) { return 1 + recurse(n+1) } export default recurse(0)", "export default 42"]) {
              const next = once(worker, "message")
              worker.postMessage({ source, language: "javascript", filename: "<runCode>",
                memoryLimitBytes: 8388608, ctrl: new SharedArrayBuffer(8) })
              console.log(JSON.stringify((await next)[0]))
            }
          } finally {
            await worker.terminate()
          }
        `
        const child = yield* spawn("", "--input-type=module", ["-e", script], {
          cwd: new URL("../..", import.meta.url).pathname,
        })
        expect(yield* child.exit, child.err.join("\n")).toBe(0)
        expect(child.out.map((line) => JSON.parse(line))).toMatchObject([
          { status: "error", error: { message: expect.stringMatching(/stack|recursion/iu) } },
          { status: "success", result: 42 },
        ])
        expect(child.err.join("\n")).not.toMatch(/JS_FreeRuntime|Assertion failed/u)
      }).pipe(Effect.timeout("10 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    15_000,
  )

  it.live(
    "replaces the WASM engine when inspection or disposal traps while preserving non-success replies",
    () =>
      Effect.gen(function* () {
        const script = `
          import { Worker } from "node:worker_threads"
          const probe = (mode) => new Promise((resolve, reject) => {
            const code = [
              'import { parentPort } from "node:worker_threads"',
              'import { QuickJSContext, QuickJSRuntime, QuickJSWASMModule } from "quickjs-emscripten-core"',
              'const mode = ' + JSON.stringify(mode),
              'const engines = new Set()',
              'let disposals = 0',
              'let trapDump = mode === "dump" || mode === "host-range"',
              'let trapDispose = mode.startsWith("dispose-")',
              'const newRuntime = QuickJSWASMModule.prototype.newRuntime',
              'QuickJSWASMModule.prototype.newRuntime = function (...args) {',
              '  engines.add(this)',
              '  return newRuntime.apply(this, args)',
              '}',
              'const dispose = QuickJSRuntime.prototype.dispose',
              'QuickJSRuntime.prototype.dispose = function (...args) {',
              '  if (trapDispose) { trapDispose = false; throw new WebAssembly.RuntimeError("synthetic disposal trap") }',
              '  disposals++',
              '  return dispose.apply(this, args)',
              '}',
              'const dump = QuickJSContext.prototype.dump',
              'QuickJSContext.prototype.dump = function (...args) {',
              '  if (trapDump) { trapDump = false; throw new (mode === "host-range" ? RangeError : WebAssembly.RuntimeError)("synthetic dump trap") }',
              '  return dump.apply(this, args)',
              '}',
              'await import("#runtime/platform/code-worker.ts")',
              'const origPost = parentPort.postMessage.bind(parentPort)',
              'parentPort.postMessage = (reply) => origPost({ reply, engines: engines.size, disposals })',
              'origPost({ ready: true })',
            ].join("\\n")
            const firstSource =
              mode === "dump"
                ? 'throw new Error("boom")'
                : mode === "dispose-success"
                  ? "export default 7"
                  : 'throw new RangeError("original")'
            const req = (source) => ({
              source,
              language: "javascript",
              filename: "<runCode>",
              memoryLimitBytes: 8388608,
              ctrl: new SharedArrayBuffer(8),
            })
            const worker = new Worker(code, { eval: true, execArgv: ["--conditions=spindle-source"] })
            const replies = []
            worker.on("message", (msg) => {
              if (msg.ready) {
                worker.postMessage(req(firstSource))
                return
              }
              replies.push(msg)
              if (replies.length === 1) {
                worker.postMessage(req("export default 42"))
                return
              }
              void worker.terminate().then(() => resolve(replies))
            })
            worker.on("error", reject)
          })
          const results = []
          for (const mode of ["dump", "host-range", "dispose-success", "dispose-error", "guest-range"]) {
            results.push(await probe(mode))
          }
          console.log(JSON.stringify(results))
        `
        const child = yield* spawn("", "--input-type=module", ["-e", script], {
          cwd: new URL("../..", import.meta.url).pathname,
        })
        expect(yield* child.exit, child.err.join("\n")).toBe(0)
        expect(JSON.parse(child.out.join(""))).toMatchObject([
          [
            { reply: { status: "error", error: { message: "synthetic dump trap" } }, engines: 1, disposals: 0 },
            { reply: { status: "success", result: 42 }, engines: 2, disposals: 1 },
          ],
          [
            { reply: { status: "error", error: { message: "synthetic dump trap" } }, engines: 1, disposals: 0 },
            { reply: { status: "success", result: 42 }, engines: 2, disposals: 1 },
          ],
          [
            { reply: { status: "error", error: { message: "synthetic disposal trap" } }, engines: 1, disposals: 0 },
            { reply: { status: "success", result: 42 }, engines: 2, disposals: 1 },
          ],
          [
            {
              reply: { status: "error", error: { name: "RangeError", message: "original" } },
              engines: 1,
              disposals: 0,
            },
            { reply: { status: "success", result: 42 }, engines: 2, disposals: 1 },
          ],
          [
            {
              reply: { status: "error", error: { name: "RangeError", message: "original" } },
              engines: 1,
              disposals: 1,
            },
            { reply: { status: "success", result: 42 }, engines: 1, disposals: 2 },
          ],
        ])
      }).pipe(Effect.timeout("10 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    15_000,
  )
})
