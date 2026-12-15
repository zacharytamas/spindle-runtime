import { describe, expect, it } from "@effect/vitest"
import { sleep } from "#conformance/scenarios/harness.ts"
import { useCodeState, withinSecond } from "#runtime/test/execution/code-fixtures.ts"

const withCodeState = useCodeState()

// Long enough for a run that could settle on its own to have done so.
const SETTLE_WINDOW_MS = 100

const pendingSources = {
  export: "export default new Promise(() => {})",
  "top-level await": "await new Promise(() => {}); export default 1",
}

describe("runCode export resolution", () => {
  it.effect("uses default or named static exports with omitted or empty arguments", () =>
    withCodeState(async (state) => {
      const source = "export default 'default value'; export const named = 'named value'"
      for (const args of [undefined, []]) {
        const execute = args === undefined ? {} : { args }
        for (const fn of [undefined, "named"]) {
          const result = await state.runCode(source, { execute: fn === undefined ? execute : { ...execute, fn } })
          expect(result).toMatchObject({
            status: "success",
            result: fn === undefined ? "default value" : "named value",
          })
        }
      }
    }),
  )

  it.effect("rejects nonempty arguments for a static export before awaiting it", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        export const item = { get then() { throw new Error("then was read") } }
        export default 1`,
        { execute: { fn: "item", args: [null] } },
      )
      expect(result).toMatchObject({ status: "error", error: { message: expect.any(String) } })
      expect(result.error?.message).not.toContain("then was read")
      expect(result).not.toHaveProperty("result")
    }),
  )

  it.effect("reports missing default and named exports before applying arguments", () =>
    withCodeState(async (state) => {
      const source = "export const other = 5"
      for (const execute of [{}, { fn: "missing", args: [1] }, { fn: "toString" }]) {
        const result = await state.runCode(source, { execute })
        expect(result, JSON.stringify(execute)).toMatchObject({ status: "link_error" })
        expect(result).not.toHaveProperty("result")
      }
    }),
  )

  it.effect("calls the default function with positional arguments and undefined this", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        export default function (record, items, enabled) {
          return [this === undefined, record.name, items[1], enabled, arguments.length]
        }`,
        { execute: { args: [{ name: "Ada" }, [0, 8], false] } },
      )
      expect(result).toMatchObject({ status: "success", result: [true, "Ada", 8, false, 3] })
    }),
  )

  it.effect("awaits the selected async function and its nested thenables", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        export default "unselected"
        export async function compute(value) {
          const thisWasUndefined = this === undefined
          await Promise.resolve()
          return { then(resolve) { resolve({ then(done) { queueMicrotask(() => done([thisWasUndefined, value + 1])) } }) } }
        }`,
        { execute: { fn: "compute", args: [8] } },
      )
      expect(result).toMatchObject({ status: "success", result: [true, 9] })
    }),
  )

  it.effect("awaits static and returned thenables including callable thenables", () =>
    withCodeState(async (state) => {
      const source = `
        const callable = () => { throw new Error("candidate called twice") }
        callable.then = function (resolve) { resolve({ then: finish => finish(this === callable ? 7 : 0) }) }
        export const staticValue = { then(resolve) { resolve(callable) } }
        export function getValue() { return callable }`
      for (const fn of ["staticValue", "getValue"]) {
        const result = await state.runCode(source, { execute: { fn } })
        expect(result, fn).toMatchObject({ status: "success", result: 7 })
      }
    }),
  )

  it.effect("settles throws and rejections from the selected export as errors", () =>
    withCodeState(async (state) => {
      for (const body of [
        'throw new Error("guest failure")',
        'return Promise.reject(new Error("guest failure"))',
        'return { then(resolve, reject) { reject(new Error("guest failure")) } }',
        'return { get then() { throw new Error("guest failure") } }',
      ]) {
        const result = await state.runCode(`export function run() { ${body} }; export default 0`, {
          execute: { fn: "run" },
        })
        expect(result, body).toMatchObject({ status: "error", error: { message: "guest failure" } })
        expect(result).not.toHaveProperty("result")
      }
    }),
  )

  it.effect("distinguishes a selected undefined value from an absent export", () =>
    withCodeState(async (state) => {
      const result = await state.runCode("export const empty = undefined; export default 42", {
        execute: { fn: "empty" },
      })
      expect(result.status).toBe("success")
      expect(Object.hasOwn(result, "result")).toBe(true)
      expect(result.result).toBeUndefined()
    }),
  )

  it.effect("finishes dependency and entry top-level await before calling the export", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        import { events } from './events.ts'
        events.push('entry')
        await new Promise(resolve => queueMicrotask(() => { events.push('entry job'); resolve() }))
        export function read() { return [...events, 'selected'] }`,
        {
          execute: { fn: "read" },
          modules: {
            "./events.ts": `
          export const events = ['dependency']
          await Promise.resolve().then(() => events.push('promise'))
          await new Promise(resolve => queueMicrotask(() => { events.push('dependency job'); resolve() }))`,
          },
        },
      )
      expect(result).toMatchObject({
        status: "success",
        result: ["dependency", "promise", "dependency job", "entry", "entry job", "selected"],
      })
    }),
  )

  it.effect("resolves the entry's default export even when it exports then after top-level await", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        "await 0; export default 7; export function then(resolve) { resolve({ default: 9 }) }",
      )
      expect(result).toMatchObject({ status: "success", result: 7 })
    }),
  )

  for (const [label, source] of Object.entries(pendingSources)) {
    it.effect(`keeps a pending ${label} running until the caller terminates it`, () =>
      withCodeState(async (state) => {
        // A warm Worker, so loading it does not stand in for a run that stays pending.
        await expect(state.runCode("export default 0")).resolves.toMatchObject({ status: "success" })
        const run = state.runCode(source)
        await sleep(SETTLE_WINDOW_MS)
        expect(run.running).toBe(true)
        const stopped = performance.now()
        run.terminate("caller stopped")
        const result = await withinSecond(run)
        expect(performance.now() - stopped).toBeLessThan(50)
        expect(result).toMatchObject({
          status: "terminated",
          error: { name: "TerminatedError", message: expect.stringContaining("caller stopped") },
        })
      }),
    )
  }

  it.effect("keeps the Worker healthy after terminating pending exports, awaits, and dynamic import cycles", () =>
    withCodeState(async (state) => {
      const cycle = {
        "./a.js": 'await import("./b.js"); export default "a"',
        "./b.js": 'await import("./a.js"); export default "b"',
      }
      await expect(state.runCode("export default 0")).resolves.toMatchObject({ status: "success" })
      for (const [source, options] of [
        [pendingSources.export, {}],
        [pendingSources["top-level await"], {}],
        ['export { default } from "./a.js"', { language: "javascript", modules: cycle }],
      ] as const) {
        const run = state.runCode(source, options)
        await sleep(SETTLE_WINDOW_MS)
        expect(run.running, source).toBe(true)
        run.terminate("caller stopped")
        await expect(withinSecond(run)).resolves.toMatchObject({ status: "terminated" })
      }
      const imports = JSON.parse('{"__proto__": {"value": 3}}')
      for (let index = 0; index < 12; index++) {
        const result =
          index % 2 === 0
            ? await state.runCode('import { value } from "__proto__"; export default value', { imports })
            : await state.runCode(`export default ${index}`)
        expect(result, String(index)).toMatchObject({ status: "success", result: index % 2 === 0 ? 3 : index })
      }
    }),
  )
})
