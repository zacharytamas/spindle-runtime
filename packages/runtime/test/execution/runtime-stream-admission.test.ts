import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { freshState } from "#runtime/test/execution/code-fixtures.ts"
import {
  configured,
  connect,
  peer,
  removeThread,
  settledSoon,
  streamRuntime,
} from "#runtime/test/execution/runtime-stream-fixtures.ts"
import { childHandle, seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const refused = { ok: false, code: "refused", error: expect.any(String) }

describe("runtime stream admission against the store", () => {
  it("refuses an open from a handle kept past its thread's deletion", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const state = await rt.runPromise(freshState)
    await rt.runPromise(removeThread(state.threadId))
    await expect(configured(state).open({ capability: "echo" })).resolves.toEqual(refused)
    expect(remote.host.open).not.toHaveBeenCalled()
  })

  it("refuses an open from a retained child handle after the child is deleted", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const root = await rt.runPromise(freshState)
    const child = await childHandle(root, (await rt.runPromise(seedChild(root.threadId))).id)
    await rt.runPromise(removeThread(child.threadId))
    await expect(configured(child).open({ capability: "echo" })).resolves.toEqual(refused)
    expect(remote.host.open).not.toHaveBeenCalled()
  })

  it("refuses opens from kept and fresh handles after termination", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const kept = await rt.runPromise(freshState)
    const stream = await connect(kept)
    await kept.terminate()
    await expect(settledSoon(stream.closed)).resolves.toMatchObject({ ok: false })
    const fresh = await rt.runPromise(stateAtRest(kept.threadId))
    await expect(configured(kept).open({ capability: "echo" })).resolves.toEqual(refused)
    await expect(configured(fresh).open({ capability: "echo" })).resolves.toEqual(refused)
    expect(remote.host.open).toHaveBeenCalledOnce()
  })

  it("ends on a repeat termination a stream that another process's termination left open", async () => {
    const remote = peer()
    await Effect.runPromise(
      withDatabaseFile((filename) =>
        Effect.promise(async () => {
          const here = streamRuntime(remote.host, filename)
          const there = streamRuntime(peer().host, filename)
          try {
            const state = await here.runPromise(freshState)
            const stream = await connect(state)
            await (await there.runPromise(stateAtRest(state.threadId))).terminate()
            await expect(settledSoon(stream.closed)).resolves.toBe("pending")
            await state.terminate()
            await expect(settledSoon(stream.closed)).resolves.toEqual({ ok: false, error: "The thread was terminated" })
          } finally {
            await there.dispose()
            await here.dispose()
          }
        }),
      ),
    )
  })
})
