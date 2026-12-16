import { describe, expect, it } from "@effect/vitest"
import type { CodeExecution } from "@standardagents/spec"
import { sleep } from "#conformance/scenarios/harness.ts"
import { useCodeState, withinSecond } from "#runtime/test/execution/code-fixtures.ts"

const withCodeState = useCodeState()

const MiB = 1024 * 1024

describe("runCode limits", () => {
  for (const [label, requested, effective] of [
    ["requested heap limit", 8 * MiB, 8 * MiB],
    ["default heap limit", undefined, 64 * MiB],
    ["clamped heap limit", 512 * MiB, 256 * MiB],
  ] as const) {
    it.effect(`reports the ${label} in bytes on allocation failure`, () =>
      withCodeState(async (state) => {
        const options = requested === undefined ? undefined : { memoryLimitBytes: requested }
        const bytes = effective + MiB
        await expect(
          state.runCode("export default new ArrayBuffer(1048576).byteLength", options),
        ).resolves.toMatchObject({
          status: "success",
          result: MiB,
        })
        const result = await state.runCode(`export default new ArrayBuffer(${bytes}).byteLength`, options)
        expect(result).toMatchObject({
          status: "memory",
          error: {
            name: "MemoryLimitError",
            message: expect.stringContaining(String(effective)),
          },
          logs: [],
          reports: [],
        })
        expect(result).not.toHaveProperty("result")
        expect(result).not.toHaveProperty("memoryUsedBytes")
        await expect(state.runCode("export default 1")).resolves.toMatchObject({ status: "success", result: 1 })
      }),
    )
  }

  it.effect("settles a thrown out-of-memory message as an ordinary error", () =>
    withCodeState(async (state) => {
      for (const [thrown, name] of [
        ['new Error("out of memory")', "Error"],
        ['new RangeError("out of memory")', "RangeError"],
        ['{ name: "InternalError", message: "out of memory" }', "InternalError"],
      ] as const) {
        const result = await state.runCode(`throw ${thrown}`, { language: "javascript" })
        expect(result, thrown).toMatchObject({ status: "error", error: { name, message: "out of memory" } })
      }
      const captureProto = `
        let proto;
        try {
          let text = "a";
          for (let index = 0; index < 31; index++) { text += text; }
        } catch (error) {
          proto = Object.getPrototypeOf(error);
        }`
      await expect(
        state.runCode(
          `${captureProto}\nconst fake = Object.create(proto); fake.message = "out of memory"; throw fake`,
          {
            language: "javascript",
          },
        ),
      ).resolves.toMatchObject({ status: "error", error: { name: "InternalError", message: "out of memory" } })
      await expect(
        state.runCode(
          `${captureProto}\nconst fake = Object.create(proto);\nObject.defineProperty(fake, "message", { enumerable: true, get: () => "out of memory" });\nthrow fake`,
          { language: "javascript" },
        ),
      ).resolves.toMatchObject({ status: "error", error: { name: "InternalError", message: "out of memory" } })
      await expect(state.runCode("export default typeof InternalError")).resolves.toMatchObject({
        status: "success",
        result: "undefined",
      })
    }),
  )

  it.effect("settles a limit too small for the sandbox's own setup as memory and keeps the Worker", () =>
    withCodeState(async (state) => {
      await expect(state.runCode("export default 1", { memoryLimitBytes: 1024 })).resolves.toMatchObject({
        status: "memory",
        error: { name: "MemoryLimitError", message: expect.stringContaining("1024") },
      })
      await expect(state.runCode("export default 2")).resolves.toMatchObject({ status: "success", result: 2 })
    }),
  )

  it.effect("settles stack exhaustion as a runtime error and accepts another call", () =>
    withCodeState(async (state) => {
      const result = await state.runCode("function recurse(n) { return 1 + recurse(n+1) }\nexport default recurse(0)")
      expect(result).toMatchObject({ status: "error", error: { message: expect.stringMatching(/stack|recursion/iu) } })
      expect(result).not.toHaveProperty("result")
      await expect(state.runCode("export default 2")).resolves.toMatchObject({ status: "success", result: 2 })
    }),
  )

  for (const [label, source] of [
    ["tight loop", "while (true) {}"],
    ["backtracking regular expression", "export default /(a+)+$/.test('a'.repeat(64) + '!')"],
  ] as const) {
    it.effect(`keeps host timers responsive and terminates a ${label} within 50 ms`, () =>
      withCodeState(async (state) => {
        // Warm the worker before timing cancellation so startup does not stand in for guest execution.
        await expect(state.runCode("export default 1")).resolves.toMatchObject({ status: "success", result: 1 })
        const run = state.runCode(source)
        try {
          await sleep(50)
          expect(run.running).toBe(true)
          const started = performance.now()
          run.terminate("caller stopped")
          run.terminate("second reason")
          const result = await withinSecond(run)
          const latency = performance.now() - started
          expect(result).toMatchObject({
            status: "terminated",
            error: { message: expect.stringContaining("caller stopped") },
          })
          expect(latency).toBeLessThanOrEqual(50)
          expect(run.running).toBe(false)
          run.terminate("already settled")
          await expect(run).resolves.toEqual(result)
        } finally {
          run.terminate()
          await run
        }
      }),
    )
  }

  it.effect("honors termination before dispatch even when the first statement throws", () =>
    withCodeState(async (state) => {
      const run = state.runCode('throw new Error("guest ran"); export default 0')
      run.terminate()
      const result = await run
      expect(result).toMatchObject({ status: "terminated", error: { message: expect.any(String) } })
      expect(result).not.toHaveProperty("result")
      expect(run.running).toBe(false)
    }),
  )

  it.effect(
    "allows uninterrupted computation beyond two seconds",
    () =>
      withCodeState(async (state) => {
        const result = await state.runCode(
          "const start = Date.now(); while (Date.now() - start < 2100) {} export default Date.now() - start >= 2100",
        )
        expect(result).toMatchObject({ status: "success", result: true })
        expect(result.durationMs).toBeGreaterThanOrEqual(2099)
      }),
    10_000,
  )

  it.effect(
    "rejects the 33rd admission while 32 runs remain active",
    () =>
      withCodeState(async (state) => {
        const active: CodeExecution[] = []
        let stopped
        try {
          for (let i = 0; i < 32; i++) {
            active.push(state.runCode("while (true) {}"))
          }
          const refused = await withinSecond(state.runCode("export default 33"))
          expect(refused).toMatchObject({
            status: "error",
            error: {
              name: "ResourceLimitError",
              message: "Maximum concurrent code executions (32) exceeded",
            },
          })
          expect(active.every((run) => run.running)).toBe(true)
        } finally {
          for (const run of active) {
            run.terminate()
          }
          stopped = await Promise.all(active)
        }
        expect(stopped.map((result) => result.status)).toStrictEqual(Array.from({ length: 32 }, () => "terminated"))
      }),
    15_000,
  )
})
