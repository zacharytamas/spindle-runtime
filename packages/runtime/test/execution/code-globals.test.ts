import { describe, expect, it } from "@effect/vitest"
import type { CodeExecution } from "@standardagents/spec"
import { useCodeState } from "#runtime/test/execution/code-fixtures.ts"

const withCodeState = useCodeState()

const observeBindings = `[π, label, typeof report, typeof console,
  ...["π", "label", "report", "console"].map(k => [k in globalThis, Object.keys(globalThis).includes(k)])]`
const visible = ["pi", "module", "function", "object", ...Array.from({ length: 4 }, () => [false, false])]
const levels = ["log", "info", "warn", "error", "debug"] as const

describe("runCode module globals", () => {
  it.effect("exposes Unicode globals, report and console in entry and dependency lexical scopes", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(`import dep from "./dep.js"; export default [${observeBindings}, dep]`, {
        globals: { π: "pi", label: "module" },
        modules: { "./dep.js": `export default ${observeBindings}` },
        report: () => {},
      })
      expect(result).toMatchObject({ status: "success", result: [visible, visible] })
    }),
  )

  it.effect("honors module declarations and block-hoisted var while preserving unshadowed globals", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        import { n as imported } from "pkg"
        import { observations } from "./fn.js"
        import { className } from "./class.js"
        const c = 1; let l = 2; var v = 3; function f() { return 4 } class C {}
        if (true) { { var hoisted = 5 } }
        const local = []
        for (const x of ["loop"]) { local.push(x) }
        try { throw "catch" } catch (x) { local.push(x) }
        { const x = "block"; local.push(x) }
        function nested() { var x = "function"; return x }
        export default [c,l,v,f(),C.name,hoisted,imported,observations,className,local,nested(),x]`,
        {
          globals: Object.fromEntries(
            ["c", "l", "v", "f", "C", "hoisted", "imported", "NamedFn", "NamedClass", "x"].map((k) => [k, "outer"]),
          ),
          imports: { pkg: { n: 6 } },
          modules: {
            "./fn.js": "export default function NamedFn() {return 7}; export const observations = [NamedFn(), x]",
            "./class.js": "export default class NamedClass {}; export const className = NamedClass.name",
          },
        },
      )
      expect(result).toMatchObject({
        status: "success",
        result: [1, 2, 3, 4, "C", 5, 6, [7, "outer"], "NamedClass", ["loop", "catch", "block"], "function", "outer"],
      })
    }),
  )

  it.effect("exports injected globals directly while undefined exports still fail where written", () =>
    withCodeState(async (state) => {
      const globals = { x: "outer" }
      const entry = await state.runCode("export { x as default }", { globals })
      const dependency = await state.runCode('import dep from "./dep.js"; export default dep', {
        globals,
        modules: { "./dep.js": "export { x as default }" },
      })
      const missing = await state.runCode("const y = 1\nexport { x, missing }", { globals, language: "javascript" })
      expect([entry, dependency]).toMatchObject([
        { status: "success", result: "outer" },
        { status: "success", result: "outer" },
      ])
      expect(missing).toMatchObject({
        status: "link_error",
        error: { name: "SyntaxError", message: "Export 'missing' is not defined", line: 2, column: 13 },
      })
    }),
  )

  it.effect("maps TypeScript diagnostics after resolving an injected global", () =>
    withCodeState(async (state) => {
      const line = "if (answer === Shade.Light) { missingBinding }"
      const source = ["enum Shade {", "  Light = 4", "}", line, "export default 0"].join("\n")
      const result = await state.runCode('export { default } from "./dep.ts"', {
        globals: { answer: 4 },
        filename: "main.ts",
        modules: { "./dep.ts": source },
      })
      expect(result).toMatchObject({
        status: "error",
        error: {
          name: "ReferenceError",
          message: expect.stringContaining("missingBinding"),
          filename: "./dep.ts",
          line: 4,
          column: line.indexOf("missingBinding") + 1,
        },
      })
    }),
  )
})

describe("runCode report", () => {
  it.effect("publishes each snapshot before its sink runs and reflects synchronous sink errors", () =>
    withCodeState(async (state) => {
      const before: (readonly unknown[])[] = []
      const run: CodeExecution = state.runCode(
        `
        const data = { nested: { n: 1 } }
        report(data)
        data.nested.n = 2
        let caught
        try { report(data) } catch (e) { caught = [e instanceof Error, e.name, e.message, e.stack ?? ""] }
        data.nested.n = 3
        report(data)
        export default caught`,
        {
          report: (value) => {
            before.push(run.reports)
            const { nested } = value as { nested: { n: number } }
            nested.n = 99
            if (before.length === 2) {
              const error = new RangeError("sink refused")
              error.stack = "RangeError: sink refused\n    at privateSink (/host/private/sink.ts:4:2)"
              throw error
            }
          },
        },
      )
      const result = await run
      const snapshots = [1, 2, 3].map((n) => ({ nested: { n } }))
      expect(result).toMatchObject({
        status: "success",
        result: [true, "RangeError", "sink refused", expect.any(String)],
      })
      expect(JSON.stringify(result.result)).not.toMatch(
        /privateSink|\/host\/private|code-worker-host|code-globals\.test|node:internal/u,
      )
      expect(before).toStrictEqual([snapshots.slice(0, 1), snapshots.slice(0, 2), snapshots])
      expect(run.reports).toStrictEqual(snapshots)
      expect(result.reports).toStrictEqual(snapshots)
    }),
  )

  it.effect("completes with an unsettled sink and absorbs asynchronous sink rejections", () =>
    withCodeState(async (state) => {
      const late = Promise.withResolvers<undefined>()
      const seen: unknown[] = []
      try {
        const result = await state.runCode("report(1); report(2); export default 3", {
          report: (v) => {
            seen.push(v)
            return v === 1 ? late.promise : Promise.reject(new Error("async sink"))
          },
        })
        expect(result).toMatchObject({ status: "success", result: 3, reports: [1, 2] })
        expect(seen).toEqual([1, 2])
        late.reject(new Error("settled after the run"))
        await expect(state.runCode("export default 4")).resolves.toMatchObject({ status: "success", result: 4 })
      } finally {
        late.resolve(undefined)
      }
    }),
  )

  it.effect("rejects conflicting report options and only records transferable reports", () =>
    withCodeState(async (state) => {
      const seen: unknown[] = []
      const report = (v: unknown) => {
        seen.push(v)
      }
      expect(() => state.runCode("export default 1", { report, globals: { report: undefined } })).toThrow(
        expect.objectContaining({ _tag: "InvalidArguments" }),
      )
      const run = state.runCode(
        `
        const errors = []
        for (const value of [() => 1, {nested: [Promise.resolve(1)]}, new (class Example {})()]) {
          try { report(value); errors.push("accepted") } catch (e) { errors.push([e instanceof Error, e.name]) }
        }
        report("ok")
        export default errors`,
        { report },
      )
      const result = await run
      expect(result).toMatchObject({
        status: "success",
        result: Array.from({ length: 3 }, () => [true, "SerializationError"]),
        reports: ["ok"],
      })
      expect(run.reports).toEqual(["ok"])
      expect(seen).toEqual(["ok"])
    }),
  )

  it.effect(
    "refuses the 10001st report before recording or forwarding it",
    () =>
      withCodeState(async (state) => {
        const seen: unknown[] = []
        const run = state.runCode(
          `
        for (let i = 0; i < 10000; i++) report(i)
        let overflow
        try { report(10000) } catch(e) { overflow = e.name }
        export default overflow`,
          {
            report: (v) => {
              seen.push(v)
            },
          },
        )
        const result = await run
        const accepted = Array.from({ length: 10_000 }, (_, i) => i)
        expect([result.status, result.result]).toEqual(["success", "RangeError"])
        expect(result.reports).toEqual(accepted)
        expect(run.reports).toEqual(accepted)
        expect(seen).toEqual(accepted)
      }),
    60_000,
  )

  it.effect(
    "refuses reports beyond 16 MiB of aggregate retained bytes",
    () =>
      withCodeState(async (state) => {
        const bytes = 8 * 1024 * 1024 - 1024
        const lengths: number[] = []
        const run = state.runCode(
          `
        const value = new ArrayBuffer(${bytes})
        report(value); report(value)
        let overflow
        try { report(new ArrayBuffer(4096)) } catch(e) { overflow = e.name }
        export default overflow`,
          {
            memoryLimitBytes: 268_435_456,
            report: (value) => {
              lengths.push((value as ArrayBuffer).byteLength)
            },
          },
        )
        const result = await run
        expect([result.status, result.result]).toEqual(["success", "RangeError"])
        expect(lengths).toEqual([bytes, bytes])
        for (const reports of [run.reports, result.reports]) {
          expect(reports.map((v) => (v as ArrayBuffer).byteLength)).toEqual([bytes, bytes])
        }
      }),
    30_000,
  )

  it.effect(
    "counts report bytes as UTF-8",
    () =>
      withCodeState(async (state) => {
        // Each report is 8.7 MB as UTF-8 and 5.8 MB as UTF-16.
        const run = state.runCode(
          `
        const text = "中".repeat(2900000)
        report(text)
        let overflow
        try { report(text) } catch (e) { overflow = e.name }
        export default overflow`,
          { memoryLimitBytes: 268_435_456, report: () => {} },
        )
        const result = await run
        expect([result.status, result.result]).toEqual(["success", "RangeError"])
        expect(result.reports.map((v) => (v as string).length)).toEqual([2_900_000])
      }),
    30_000,
  )
})

describe("runCode console", () => {
  it.effect("captures five levels in call order with timestamps and cloned arguments", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(`
        const data = {n:0}
        for (const level of ["log","info","warn","error","debug"]) { console[level](level, data); data.n++ }
        export default [Object.isFrozen(console), "console" in globalThis, Object.keys(globalThis).includes("console")]`)
      expect(result).toMatchObject({ status: "success", result: [true, false, false] })
      expect(result.logs.map(({ level, args }) => [level, args])).toStrictEqual(
        levels.map((level, i) => [level, [level, { n: i }]]),
      )
      const times = result.logs.map((log) => log.timestamp)
      expect(times).toEqual(times.map(() => expect.any(Number)))
      expect(times.filter((t) => Number.isSafeInteger(t) && t > 0)).toHaveLength(5)
    }),
  )

  it.effect("formats individual non-transferable console arguments safely", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(`
        const broken = { get value() { throw new Error("unreadable") } }
        console.warn(7, () => 1, Symbol("x"), new Error("data"), new (class Example {})(), broken)
        export default 8`)
      expect(result).toMatchObject({ status: "success", result: 8 })
      expect(result.logs.map((log) => log.args)).toEqual([[7, ...Array.from({ length: 5 }, () => expect.any(String))]])
    }),
  )

  it.effect(
    "drops excess console calls at 1000 retained entries",
    () =>
      withCodeState(async (state) => {
        const result = await state.runCode("for (let i = 0; i < 1002; i++) console.info(i); export default 'done'")
        expect(result).toMatchObject({ status: "success", result: "done" })
        expect(result.logs.map((log) => log.args)).toEqual(Array.from({ length: 1000 }, (_, i) => [i]))
      }),
    30_000,
  )

  it.effect(
    "drops excess console calls at 4 MiB of aggregate bytes",
    () =>
      withCodeState(async (state) => {
        const bytes = 2 * 1024 * 1024 - 1024
        const result = await state.runCode(
          `const data = new ArrayBuffer(${bytes})
        console.log(0, data); console.log(1, data); console.log(2, new ArrayBuffer(4096))
        export default "done"`,
          { memoryLimitBytes: 268_435_456 },
        )
        expect(result).toMatchObject({ status: "success", result: "done" })
        expect(result.logs.map(({ args }) => [args[0], (args[1] as ArrayBuffer).byteLength])).toEqual([
          [0, bytes],
          [1, bytes],
        ])
      }),
    30_000,
  )

  it.effect("keeps shared references within one console call", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(`
        const shared = { n: 1 }
        console.log(shared, shared); console.log(shared, shared, Symbol("x"))
        export default 0`)
      expect(result.status, result.error?.message).toBe("success")
      const [whole, fallback] = result.logs.map((log) => log.args)
      expect(whole?.[0]).toStrictEqual({ n: 1 })
      expect(whole?.[0]).toBe(whole?.[1])
      expect(fallback).toEqual([{ n: 1 }, { n: 1 }, expect.any(String)])
    }),
  )

  it.effect("counts console bytes as UTF-8", () =>
    withCodeState(async (state) => {
      // Each log is 2.4 MB as UTF-8 and 1.6 MB as UTF-16.
      const result = await state.runCode(
        `const text = "中".repeat(800000)
        console.log(text); console.log(text)
        export default "done"`,
        { memoryLimitBytes: 268_435_456 },
      )
      expect(result).toMatchObject({ status: "success", result: "done" })
      expect(result.logs.map(({ args }) => (args[0] as string).length)).toEqual([800_000])
    }),
  )

  it.effect("yields capture to an own console binding including undefined", () =>
    withCodeState(async (state) => {
      const calls: string[] = []
      const source = 'console?.log("caller"); export default [typeof console, "console" in globalThis]'
      const plain = await state.runCode(source)
      const absent = await state.runCode(source, { globals: { console: undefined } })
      const custom = await state.runCode(source, {
        globals: {
          console: {
            log: (v: string) => {
              calls.push(v)
            },
          },
        },
      })
      expect(plain).toMatchObject({
        status: "success",
        result: ["object", false],
        logs: [{ level: "log", args: ["caller"] }],
      })
      expect(absent).toMatchObject({ status: "success", result: ["undefined", false], logs: [] })
      expect(custom).toMatchObject({ status: "success", result: ["object", false], logs: [] })
      expect(calls).toEqual(["caller"])
    }),
  )

  it.effect(
    "drops console calls past the byte limit instead of logging [unprintable]",
    () =>
      withCodeState(async (state) => {
        const result = await state.runCode(
          `
          console.log("中".repeat(6_000_000))
          console.log(Symbol("x"), "中".repeat(6_000_000))
          console.log({ toString() { return "中".repeat(2_000_000) }, fn: () => 1 })
          console.log("kept")
          export default 0`,
          { memoryLimitBytes: 268_435_456 },
        )
        expect(result.status, result.error?.message).toBe("success")
        expect(result.logs.map((log) => log.args)).toEqual([["kept"]])
      }),
    30_000,
  )

  it.effect(
    "does not spend a log slot on a mixed call whose parts exceed the aggregate byte budget",
    () =>
      withCodeState(async (state) => {
        const result = await state.runCode(
          `
          for (let i = 0; i < 999; i++) console.log(i)
          console.log(Symbol("x"), new Uint8Array(2 * 1024 * 1024), new Uint8Array(2 * 1024 * 1024))
          console.log("kept")
          export default 0`,
          { memoryLimitBytes: 268_435_456 },
        )
        expect(result.status, result.error?.message).toBe("success")
        expect(result.logs).toHaveLength(1000)
        expect(result.logs[999]?.args).toEqual(["kept"])
      }),
    30_000,
  )
})
