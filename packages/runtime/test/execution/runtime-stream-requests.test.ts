import { describe, expect, it } from "@effect/vitest"
import { ManagedRuntime } from "effect"
import { vi } from "vitest"
import { sleep } from "#conformance/scenarios/harness.ts"
import { freshState } from "#runtime/test/execution/code-fixtures.ts"
import { configured, peer, streamOptions } from "#runtime/test/execution/runtime-stream-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const MALFORMED: readonly unknown[] = [
  null,
  "echo",
  [{ capability: "echo" }],
  {},
  { capability: "" },
  { capability: 7 },
  { capability: "echo", metadata: ["a"] },
  { capability: "echo", metadata: new Map() },
  { capability: "echo", metadata: null },
  { capability: "echo", timeoutMs: 0 },
  { capability: "echo", timeoutMs: -1 },
  { capability: "echo", timeoutMs: Number.NaN },
  { capability: "echo", timeoutMs: Number.POSITIVE_INFINITY },
  { capability: "echo", timeoutMs: "5" },
  { capability: "echo", timeoutMs: null },
]

describe("RuntimeStreams.open requests", () => {
  it("refuses each malformed request without throwing or calling the host", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = ManagedRuntime.make(makeLayer(treeSetup().setup, streamOptions(remote.host)))
    onTestFinished(() => rt.dispose())
    const { open } = configured(await rt.runPromise(freshState))
    for (const request of MALFORMED) {
      await expect(open(request as never), JSON.stringify(request) ?? "").resolves.toEqual({
        ok: false,
        code: "refused",
        error: expect.any(String),
      })
    }
    expect(remote.host.open).not.toHaveBeenCalled()
  })

  it("waits past a deadline above the 2^31 - 1 ms timer limit", async ({ onTestFinished }) => {
    const remote = peer()
    const late = Promise.withResolvers<typeof remote.connection>()
    const open = vi.fn<() => Promise<typeof remote.connection>>(() => late.promise)
    const rt = ManagedRuntime.make(makeLayer(treeSetup().setup, streamOptions({ open })))
    onTestFinished(() => rt.dispose())
    const pending = configured(await rt.runPromise(freshState)).open({ capability: "echo", timeoutMs: 3e9 })
    await sleep(20)
    late.resolve(remote.connection)
    const result = await pending
    expect(result.ok).toBe(true)
    if (result.ok) {
      result.stream.close("done")
    }
  })
})
