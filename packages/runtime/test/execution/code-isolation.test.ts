import { describe, expect, it } from "@effect/vitest"
import { Function } from "effect"
import { useCodeState } from "#runtime/test/execution/code-fixtures.ts"

const withCodeState = useCodeState()

const typescript = `
import type { Absent } from './types-only'
interface Point { x: number }
type Label = Absent
export type { Label }
enum Axis { X = 4 }
namespace Coords { export const offset = 3 }
class Box<T> { constructor(public value: T) {} }
const identity = <T>(v: T): T => v
const point = { x: Axis.X + Coords.offset } satisfies Point
const unchecked: string = identity(new Box(point as Point)).value.x
export default unchecked`

describe("runCode isolation", () => {
  it.effect("isolates globals and intrinsic prototypes from the host and the next call", () =>
    withCodeState(async (state) => {
      const read = "export default [Object.hasOwn(globalThis, 'm6Global'), ({}).m6Object, [].m6Array]"
      const write = `globalThis.m6Global = true
        Object.defineProperty(Object.prototype, 'm6Object', { value: 1, configurable: true })
        Object.defineProperty(Array.prototype, 'm6Array', { value: 2, configurable: true })`
      await expect(state.runCode(`${write}\n${read}`)).resolves.toMatchObject({
        status: "success",
        result: [true, 1, 2],
      })
      expect(Object.hasOwn(globalThis, "m6Global")).toBe(false)
      expect(Object.hasOwn(Object.prototype, "m6Object")).toBe(false)
      expect(Object.hasOwn(Array.prototype, "m6Array")).toBe(false)
      const next = await state.runCode("export default ['m6Global' in globalThis, 'm6Object' in {}, 'm6Array' in []]")
      expect(next).toMatchObject({ status: "success", result: [false, false, false] })
    }),
  )

  it.effect("provides sandbox intrinsics and omits ambient host capabilities", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        const forbidden = ['process', 'Buffer', 'Bun', 'require', 'fetch', 'console', 'setTimeout', 'setInterval',
          'WebAssembly', 'SharedArrayBuffer', 'Atomics', 'DOMException', 'performance', 'eval']
        const source = {items: [1]}
        const copy = globalThis.structuredClone(source)
        copy.items.push(2)
        const random = Math.random()
        export default {
          ambient: forbidden.filter(name => name in globalThis),
          clock: Number.isFinite(Date.now()), random: random >= 0 && random < 1,
          promise: typeof Promise, microtask: typeof queueMicrotask,
          original: source.items, clone: copy.items
        }`,
        { language: "javascript" },
      )
      expect(result).toMatchObject({
        status: "success",
        result: {
          ambient: [],
          clock: true,
          random: true,
          promise: "function",
          microtask: "function",
          original: [1],
          clone: [1, 2],
        },
      })
    }),
  )

  it.effect("reads an advancing clock and varying random numbers", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(`
        const before = Date.now()
        for (let spin = 0; spin < 1e7 && Date.now() === before; spin++) {}
        const draws = Array.from({ length: 16 }, () => Math.random())
        export default {
          advanced: Date.now() > before,
          inRange: draws.every((draw) => draw >= 0 && draw < 1),
          varied: new Set(draws).size > 1,
        }`)
      expect(result).toMatchObject({ status: "success", result: { advanced: true, inRange: true, varied: true } })
    }),
  )

  it.effect("clones errors, boxed primitives, null-prototype objects, and own __proto__ keys", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(`
        const plain = structuredClone(new Error("missing file"))
        const typed = structuredClone(new TypeError("bad", { cause: { n: 1 } }))
        const boxed = [new Number(3), new String("hi"), new Boolean(false)].map((value) => structuredClone(value))
        const bare = structuredClone(Object.create(null))
        const parsed = structuredClone(JSON.parse('{"__proto__":{"polluted":1},"ok":2}'))
        export default {
          plain: [plain instanceof Error, plain.name, plain.message],
          typed: [typed instanceof TypeError, typed.name, typed.message, typed.cause],
          boxed: [boxed[0] instanceof Number, boxed[1] instanceof String, boxed[2] instanceof Boolean,
            ...boxed.map((value) => value.valueOf())],
          bare: Object.getPrototypeOf(bare) === null,
          parsed: [Object.getPrototypeOf(parsed) === Object.prototype, Object.keys(parsed),
            Object.getOwnPropertyDescriptor(parsed, "__proto__").value, "polluted" in parsed],
        }`)
      expect(result).toMatchObject({
        status: "success",
        result: {
          plain: [true, "Error", "missing file"],
          typed: [true, "TypeError", "bad", { n: 1 }],
          boxed: [true, true, true, 3, "hi", false],
          bare: true,
          parsed: [true, ["__proto__", "ok"], { polluted: 1 }, false],
        },
      })
    }),
  )

  it.effect("disables eval and locks every dynamic function constructor", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(`
        const outcomes = [
          () => eval("1"), () => (0, eval)("1"), () => new Function("return 1"),
          () => (() => {}).constructor("return 1"), () => (async () => {}).constructor("return 1"),
          () => (function* () {}).constructor("return 1"), () => (async function* () {}).constructor("return 1"),
          () => new (class extends Function {})("return 1")
        ].map(call => { try { call(); return 'allowed' } catch (error) { return error.name } })
        const props = [Object.getOwnPropertyDescriptor(globalThis, 'Function'),
          ...[() => {}, async () => {}, function* () {}, async function* () {}].map(fn =>
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(fn), 'constructor'))]
        export default { outcomes, locked: props.map(p => p?.writable === false && p?.configurable === false) }`)
      expect(result).toMatchObject({
        status: "success",
        result: {
          outcomes: ["ReferenceError", "ReferenceError", ...Array.from({ length: 6 }, () => "TypeError")],
          locked: [true, true, true, true, true],
        },
      })
    }),
  )

  for (const language of [undefined, "typescript"] as const) {
    it.effect(`erases types and transforms TypeScript without type checking in ${language ?? "default"} mode`, () =>
      withCodeState(async (state) => {
        const run = state.runCode(typescript, language && { language })
        expect(run.running).toBe(true)
        expect(run.reports).toEqual([])
        const result = await run
        expect(run.running).toBe(false)
        expect(result).toStrictEqual({
          status: "success",
          result: 7,
          reports: [],
          logs: [],
          durationMs: expect.any(Number),
        })
        expect(result.durationMs).toBeGreaterThanOrEqual(0)
      }),
    )
  }

  it.effect("preserves an explicit undefined default export on success", () =>
    withCodeState(async (state) => {
      const result = await state.runCode("export default undefined")
      expect(result.status).toBe("success")
      expect(Object.hasOwn(result, "result")).toBe(true)
      expect(result.result).toBeUndefined()
      expect(result).not.toHaveProperty("error")
    }),
  )

  it.effect("reports a syntax error at its original TypeScript line and column", () =>
    withCodeState(async (state) => {
      const result = await state.runCode("enum Id { A, B }\n\nconst answer: number = ;\nexport default answer", {
        filename: "entry.ts",
      })
      expect(result).toMatchObject({ status: "link_error", error: { filename: "entry.ts", line: 3, column: 24 } })
      expect(result).not.toHaveProperty("result")
    }),
  )

  it.effect("maps a parse error across whitespace that TypeScript erasure rewrote", () =>
    withCodeState(async (state) => {
      const source = [
        "enum Color {",
        " Red,",
        " Blue",
        "}",
        "namespace Palette { export const blue = Color.Blue }",
        "interface Box<T> { value:T }",
        "export default 1;",
        "    export                default 2;",
      ].join("\n")
      const result = await state.runCode(source, { filename: "input.ts" })
      expect(result).toMatchObject({ status: "link_error", error: { filename: "input.ts", line: 8, column: 27 } })
    }),
  )

  it.effect("keeps parser line and column when an erased line has no source-map segment", () =>
    withCodeState(async (state) => {
      const result = await state.runCode("let N = 1;\nnamespace N { export const x = 1 }", {
        filename: "unmapped.ts",
      })
      expect(result).toMatchObject({
        status: "link_error",
        error: { filename: "unmapped.ts", line: expect.any(Number), column: expect.any(Number) },
      })
    }),
  )

  it.effect("maps UTF-16 syntax columns accurately past astral characters", () =>
    withCodeState(async (state) => {
      const result = await state.runCode('enum E { A }\nconst x = "🚀\\01";', { filename: "astral.ts" })
      expect(result).toMatchObject({ status: "link_error", error: { filename: "astral.ts", line: 2, column: 14 } })
    }),
  )

  it.effect("counts synchronous admission in durationMs", () =>
    withCodeState(async (state) => {
      const options = {
        get modules() {
          const end = performance.now() + 15
          while (performance.now() < end) {
            // Admission reads this getter synchronously, before the run starts.
          }
          return {}
        },
      }
      // A warm pool, so loading the Worker does not stand in for admission.
      await expect(state.runCode("export default 0")).resolves.toMatchObject({ status: "success", result: 0 })
      const result = await state.runCode("export default 1", options)
      expect(result).toMatchObject({ status: "success", result: 1 })
      expect(result.durationMs).toBeGreaterThanOrEqual(14)
    }),
  )

  it.effect("accepts Unicode identifiers as globals and refuses a null language", () =>
    withCodeState(async (state) => {
      expect(() => Reflect.apply(state.runCode, state, ["export default 1", { language: null }])).toThrow(
        expect.objectContaining({ _tag: "InvalidArguments" }),
      )
      await expect(state.runCode("export default 1", { globals: { π: 3.14 } })).resolves.toMatchObject({
        status: "success",
        result: 1,
      })
    }),
  )

  it.effect("reports the original syntax location for TypeScript passed as JavaScript", () =>
    withCodeState(async (state) => {
      const result = await state.runCode("// first line\nconst x: number = 7\nexport default x", {
        language: "javascript",
        filename: "entry.js",
      })
      expect(result).toMatchObject({
        status: "link_error",
        error: { line: 2, column: 8, filename: "entry.js" },
        reports: [],
        logs: [],
      })
      expect(result).not.toHaveProperty("result")
    }),
  )

  it.effect("rejects malformed source and options synchronously before admission", () =>
    withCodeState(async (state) => {
      const invalid: unknown[][] = [
        [7],
        ...[
          null,
          [],
          "invalid",
          { unknown: 0 },
          { language: "js" },
          { filename: "" },
          { filename: "a\0b" },
          { filename: "a\\b" },
          { report: 42 },
          { report: Function.constVoid, globals: { report: true } },
          { imports: [] },
          { imports: { pkg: 1 } },
          { imports: { "./bad": {} } },
          { modules: [] },
          { modules: { "./bad": 3 } },
          { modules: { "../bad": "" } },
          { modules: { "./main.ts": "" }, filename: "main.ts" },
          { globals: [] },
          { globals: { "bad-name": 1 } },
          { execute: [] },
          { execute: { fn: "" } },
          { execute: { args: 3 } },
          { execute: { extra: 1 } },
          ...[0, -1, 0.5, Infinity, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "8"].map((memoryLimitBytes) => ({
            memoryLimitBytes,
          })),
        ].map((options) => ["export default 1", options]),
      ]
      for (const args of invalid) {
        expect(() => Reflect.apply(state.runCode, state, args), JSON.stringify(args)).toThrow(
          expect.objectContaining({ _tag: "InvalidArguments" }),
        )
      }
      await expect(state.runCode("export default true")).resolves.toMatchObject({ status: "success", result: true })
    }),
  )

  it.effect("throwing option getters cannot consume execution slots", () =>
    withCodeState(async (state) => {
      const options = {
        get filename(): string {
          throw new Error("unreadable filename")
        },
      }
      for (let i = 0; i <= 32; i++) {
        expect(() => state.runCode("export default 1", options)).toThrow(
          expect.objectContaining({ _tag: "InvalidArguments" }),
        )
      }
      await expect(state.runCode("export default 7")).resolves.toMatchObject({ status: "success", result: 7 })
    }),
  )
})
