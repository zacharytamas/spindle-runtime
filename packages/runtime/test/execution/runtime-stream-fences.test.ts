import { describe, expect, it } from "@effect/vitest"
import { vi } from "vitest"
import { classify, family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { configured, streamRuntime } from "#runtime/test/execution/runtime-stream-fixtures.ts"

describe("runtime stream fences", () => {
  it("screens a relayed open's failure for values classified on the crossing", async ({ onTestFinished }) => {
    const value = "stream-diagnostic-60317"
    const open = vi.fn<() => Promise<{ ok: false; error: string }>>(() =>
      Promise.reject(new Error(`host failed near ${value}`)),
    )
    const rt = streamRuntime({ open })
    onTestFinished(() => rt.dispose())
    const { live, own } = await rt.runPromise(family)
    const streams = configured(live)
    await expect(streams.open({ capability: "echo" })).resolves.toMatchObject({
      ok: false,
      error: `host failed near ${value}`,
    })
    await classify(own, value)
    await expect(streams.open({ capability: "echo" })).rejects.toMatchObject({ _tag: "SecretInValue" })
    open.mockResolvedValueOnce({ ok: false, error: `refused near ${value}` })
    await expect(streams.open({ capability: "echo" })).rejects.toMatchObject({ _tag: "SecretInValue" })
    expect(open).toHaveBeenCalledTimes(3)
  })
})
