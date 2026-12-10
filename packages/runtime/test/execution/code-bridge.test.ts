import { describe, expect, it } from "@effect/vitest"
import { withCodeState } from "#runtime/test/execution/code-fixtures.ts"

type SandboxCallback = (value: unknown) => Promise<unknown>
const errorName = (error: unknown) => (error instanceof Error ? error.name : undefined)
const failOnHost = () => {
  const error = new TypeError("host refusal")
  error.stack = "TypeError: host refusal\n    at hostOnlyFrame (/host/private/bridge.ts:7:3)"
  throw error
}
const hostFrame = /hostOnlyFrame|\/host\/private|code-worker-host|code-bridge\.test|node_modules|node:internal/u

describe("runCode bridge", () => {
  it.effect("returns and throws synchronously with an undefined host receiver", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        const sum = add.call({ pretend: true }, 4, 5)
        let caught
        try { refuse() } catch (e) { caught = [e instanceof Error, e.name, e.message, e.stack ?? ""] }
        export default [sum, caught]`,
        {
          globals: {
            add(this: unknown, a: number, b: number) {
              return this === undefined ? a + b : -1
            },
            refuse: failOnHost,
          },
        },
      )
      expect(result).toMatchObject({
        status: "success",
        result: [9, [true, "TypeError", "host refusal", expect.any(String)]],
      })
      expect(JSON.stringify(result.result)).not.toMatch(hostFrame)
    }),
  )

  it.effect("keeps lockdown frames out of caught bridge error stacks", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        const stacks = []
        for (const f of [refuse, () => consume(Symbol()), () => later()]) {
          try { await f() } catch (e) { stacks.push([e.name, typeof e.stack, String(e.stack)]) }
        }
        export default stacks`,
        {
          globals: { refuse: failOnHost, consume: () => {}, later: () => Promise.reject(new RangeError("late")) },
        },
      )
      expect(result.status, result.error?.message).toBe("success")
      const stacks = result.result as [string, string, string][]
      expect(stacks.map(([name, type]) => [name, type])).toEqual([
        ["TypeError", "string"],
        ["SerializationError", "string"],
        ["RangeError", "string"],
      ])
      expect(JSON.stringify(stacks)).not.toMatch(/lockdown/u)
    }),
  )

  it.effect("routes concurrent host replies in reverse completion order", () =>
    withCodeState(async (state) => {
      const first = Promise.withResolvers<string>()
      const run = state.runCode(
        `
        const order = []
        const a = load("first").then(v => { order.push(v); return v })
        const b = load("second").then(v => { order.push(v); release(); return v })
        export default [await Promise.all([a, b]), order]`,
        {
          globals: {
            load: (which: string) => (which === "first" ? first.promise : Promise.resolve("two")),
            release: () => first.resolve("one"),
          },
        },
      )
      try {
        await expect(run).resolves.toMatchObject({
          status: "success",
          result: [
            ["one", "two"],
            ["two", "one"],
          ],
        })
      } finally {
        first.resolve("cleanup")
        run.terminate()
      }
    }),
  )

  it.effect("delivers immediately settled host promises on the guest microtask queue", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        const order = []
        const p = immediate()
        p.then(v => order.push(v))
        order.push("sync")
        await p
        export default [p instanceof Promise, order]`,
        { globals: { immediate: () => Promise.resolve("then") } },
      )
      expect(result).toMatchObject({ status: "success", result: [true, ["sync", "then"]] })
    }),
  )

  for (const route of ["globals", "imports", "execute.args"] as const) {
    it.effect(`delivers pre-settled and live promises through ${route}`, () =>
      withCodeState(async (state) => {
        const live = Promise.withResolvers<string>()
        const liveFailure = Promise.withResolvers<string>()
        const refused = Promise.reject(new TypeError("pre-settled"))
        // The owner also observes this rejection, including when admission itself fails.
        void refused.catch(() => {})
        const promises = [Promise.resolve(3), refused, live.promise, liveFailure.promise]
        const options = {
          globals: { globals: { promises } },
          imports: { imports: { pkg: { promises } } },
          "execute.args": { execute: { args: [promises] } },
        }
        const routeOptions = options[route]
        const globals = {
          ...("globals" in routeOptions ? routeOptions.globals : {}),
          ready: () => {
            live.resolve("delivered")
            liveFailure.reject(new RangeError("live"))
          },
        }
        const source = `${route === "imports" ? 'import { promises } from "pkg"' : ""}
          export default async (${route === "execute.args" ? "promises" : ""}) => {
            const outcomes = Promise.all(promises.map(p => p.then(v => v, e => [e instanceof Error, e.name, e.message, e.stack ?? ""])))
            ready()
            return [promises.map(p => p instanceof Promise), await outcomes]
          }`
        const result = await state.runCode(source, { ...routeOptions, globals })
        expect(result).toMatchObject({
          status: "success",
          result: [
            [true, true, true, true],
            [
              3,
              [true, "TypeError", "pre-settled", expect.any(String)],
              "delivered",
              [true, "RangeError", "live", expect.any(String)],
            ],
          ],
        })
        expect(JSON.stringify(result.result)).not.toMatch(hostFrame)
      }),
    )
  }

  it.effect("ignores late resolutions and rejections after ordinary settlement", () =>
    withCodeState(async (state) => {
      const late = Promise.withResolvers<string>()
      const lateError = Promise.withResolvers<string>()
      const seen: string[] = []
      const result = await state.runCode(
        `
        later.then(v => record(v))
        failed.catch(e => record(e.message))
        export default 7`,
        { globals: { later: late.promise, failed: lateError.promise, record: (v: string) => seen.push(v) } },
      )
      expect(result).toMatchObject({ status: "success", result: 7 })
      late.resolve("old resolution")
      lateError.reject(new Error("old rejection"))
      await expect(
        state.runCode("export default await fresh", { globals: { fresh: Promise.resolve(8) } }),
      ).resolves.toMatchObject({ status: "success", result: 8 })
      expect(seen).toEqual([])
    }),
  )

  it.effect("re-enters sync and async host functions from sandbox callbacks", () =>
    withCodeState(async (state) => {
      const promises: boolean[] = []
      const result = await state.runCode(
        `
        const sync = function (v) { return [this === undefined, double(v)] }
        const asyncFn = async function (v) { return [this === undefined, await plusOne(double(v))] }
        export default [await invoke(sync), await invoke(asyncFn)]`,
        {
          globals: {
            double: (n: number) => 2 * n,
            plusOne: (n: number) => Promise.resolve(n + 1),
            invoke: (fn: SandboxCallback) => {
              const value = fn.call({ fakeReceiver: true }, 3)
              promises.push(value instanceof Promise)
              return value
            },
          },
        },
      )
      expect(result).toMatchObject({
        status: "success",
        result: [
          [true, 6],
          [true, 7],
        ],
      })
      expect(promises).toEqual([true, true])
    }),
  )

  it.effect("expires pending and retained callbacks at ordinary settlement", () =>
    withCodeState(async (state) => {
      let saved: SandboxCallback | undefined
      let pending: Promise<unknown> | undefined
      const result = await state.runCode(
        `
        const entered = new Promise(resolve => {
          save(() => { resolve("entered"); return new Promise(() => {}) })
        })
        export default await entered`,
        {
          globals: {
            save: (fn: SandboxCallback) => {
              saved = fn
              pending = fn(0).then(() => "resolved", errorName)
            },
          },
        },
      )
      expect(result).toMatchObject({ status: "success", result: "entered" })
      expect(saved).toBeTypeOf("function")
      await expect(pending).resolves.toBe("HandleExpired")
      await expect(saved?.(1)).rejects.toMatchObject({ name: "HandleExpired" })
    }),
  )

  it.effect("expires pending callbacks as soon as a nested host call terminates the run", () =>
    withCodeState(async (state) => {
      let pending: Promise<unknown> | undefined
      const run = state.runCode(
        `
        start(async () => { stop(); return 1 })
        export default await new Promise(() => {})`,
        {
          globals: {
            start: (fn: SandboxCallback) => {
              pending = fn(0).then(() => "resolved", errorName)
            },
            stop: () => run.terminate("stopped from a host call"),
          },
        },
      )
      await expect(run).resolves.toMatchObject({ status: "terminated" })
      await expect(pending).resolves.toBe("HandleExpired")
    }),
  )

  it.effect("bridges sandbox promises in host call arguments and callback returns", () =>
    withCodeState(async (state) => {
      let unsettled: Promise<unknown> | undefined
      const result = await state.runCode(
        `
        const resolved = Promise.resolve({ n: 1 })
        const rejected = Promise.reject(new TypeError("guest refusal"))
        rejected.catch(() => {})
        const never = new Promise(() => {})
        export default await inspect({ resolved, rejected, never, again: resolved }, () => ({ p: Promise.resolve(2) }))`,
        {
          globals: {
            inspect: async (
              { resolved, rejected, never, again }: Record<string, Promise<unknown>>,
              wrap: () => Promise<{ p: Promise<unknown> }>,
            ) => {
              unsettled = never?.then(() => "resolved", errorName)
              const { p } = await wrap()
              return [
                resolved instanceof Promise,
                again === resolved,
                await resolved,
                await rejected?.then(
                  () => "resolved",
                  (error: Error) => [error.name, error.message],
                ),
                await p,
              ]
            },
          },
        },
      )
      expect(result).toMatchObject({
        status: "success",
        result: [true, true, { n: 1 }, ["TypeError", "guest refusal"], 2],
      })
      await expect(unsettled).resolves.toBe("HandleExpired")
    }),
  )

  it.effect("rejects non-transferable arguments and returns on callback promises", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(`export default await check(v => v === 0 ? Symbol("result") : 9)`, {
        globals: {
          check: async (fn: SandboxCallback) => {
            const badArg = fn(Symbol("argument"))
            const badReturn = fn(0)
            return [
              badArg instanceof Promise,
              badReturn instanceof Promise,
              await badArg.catch(errorName),
              await badReturn.catch(errorName),
              await fn(1),
            ]
          },
        },
      })
      expect(result).toMatchObject({
        status: "success",
        result: [true, true, "SerializationError", "SerializationError", 9],
      })
    }),
  )

  it.effect("reflects unmarshalable call data as catchable guest errors", () =>
    withCodeState(async (state) => {
      let received = 0
      const result = await state.runCode(
        `
        const failures = []
        for (const invoke of [() => consume(Symbol()), badReturn, asyncBadReturn]) {
          try { await invoke(); failures.push("accepted") } catch (e) { failures.push([e instanceof Error, e.name]) }
        }
        export default failures`,
        {
          globals: {
            consume: () => {
              received++
            },
            badReturn: () => new WeakMap(),
            asyncBadReturn: () => Promise.resolve(new Error("data")),
          },
        },
      )
      expect(result).toMatchObject({
        status: "success",
        result: Array.from({ length: 3 }, () => [true, "SerializationError"]),
      })
      expect(received).toBe(0)
    }),
  )

  it.effect(
    "allows 1024 pending host calls and reports overflow to the guest",
    () =>
      withCodeState(async (state) => {
        const gate = Promise.withResolvers<number>()
        try {
          const result = await state.runCode(
            `
          const pending = Array.from({length:1024}, (_, i) => hold(i))
          let overflow
          try { overflow = await hold(1024) } catch(e) { overflow = e.name }
          release()
          export default [overflow, (await Promise.all(pending)).filter(v => v === 5).length, await hold(1025)]`,
            {
              globals: {
                hold: async (i: number) => (i < 1024 ? await gate.promise : i),
                release: () => gate.resolve(5),
              },
            },
          )
          expect(result).toMatchObject({ status: "success", result: ["RangeError", 1024, 1025] })
        } finally {
          gate.resolve(0)
        }
      }),
    30_000,
  )

  it.effect("re-registers promises and functions a failed transfer staged", () =>
    withCodeState(async (state) => {
      const p = Promise.resolve(5)
      const f = (n: number) => n * 2
      const result = await state.runCode(
        `
        let first
        try { get(true) } catch (e) { first = e.name }
        const res = get(false)
        export default [first, await res.p, res.f(2)]`,
        { globals: { get: (bad: boolean) => (bad ? { p, f, bad: Symbol("bad") } : { p, f }) } },
      )
      expect(result).toMatchObject({ status: "success", result: ["SerializationError", 5, 4] })
    }),
  )

  it.effect(
    "counts promises carried in values against the 1024 pending bridges",
    () =>
      withCodeState(async (state) => {
        const gate = Promise.withResolvers<undefined>()
        try {
          const result = await state.runCode(
            `
            const outcome = (f) => { try { f(); return "ok" } catch (e) { return e.name } }
            const over = outcome(() => many(1025))
            const held = many(1024)
            const extra = outcome(() => many(1))
            release()
            const values = await Promise.all(held)
            export default [over, extra, values.length, values[1023], await many(1)[0]]`,
            {
              globals: {
                many: (n: number) => Array.from({ length: n }, (_, i) => gate.promise.then(() => i)),
                release: () => gate.resolve(undefined),
              },
            },
          )
          expect(result).toMatchObject({ status: "success", result: ["RangeError", "RangeError", 1024, 1023, 0] })
        } finally {
          gate.resolve(undefined)
        }
      }),
    30_000,
  )

  it.effect(
    "rejects the 1025th pending callback on the host",
    () =>
      withCodeState(async (state) => {
        const overflow = Promise.withResolvers<unknown>()
        const calls: Promise<unknown>[] = []
        const run = state.runCode(
          `
        launch(i => i === 1024 ? "unexpected admission" : new Promise(() => {}))
        export default new Promise(() => {})`,
          {
            globals: {
              launch: (fn: SandboxCallback) => {
                for (let i = 0; i < 1025; i++) {
                  calls.push(fn(i).then((v) => v, errorName))
                }
                overflow.resolve(calls[1024])
              },
            },
          },
        )
        try {
          await expect(Promise.race([overflow.promise, run])).resolves.toBe("RangeError")
        } finally {
          run.terminate("callback limit checked")
          await run
        }
        await expect(Promise.all(calls.slice(0, 1024))).resolves.toEqual(
          Array.from({ length: 1024 }, () => "HandleExpired"),
        )
      }),
    30_000,
  )
})
