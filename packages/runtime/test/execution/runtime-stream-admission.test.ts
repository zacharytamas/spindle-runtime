import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect } from "effect"
import { Callback } from "#runtime/execution/callback.ts"
import type { RuntimeStreamHostOpenRequest } from "#runtime/execution/runtime-streams.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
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

describe("runtime stream open deadlines", () => {
  it("times out a host that answers after the deadline without yielding", async ({ onTestFinished }) => {
    const remote = peer()
    let request: RuntimeStreamHostOpenRequest | undefined
    const rt = streamRuntime({
      open: (asked) => {
        request = asked
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
        return Promise.resolve(remote.connection)
      },
    })
    onTestFinished(() => rt.dispose())
    const state = await rt.runPromise(freshState)
    await expect(configured(state).open({ capability: "echo", timeoutMs: 5 })).resolves.toEqual({
      ok: false,
      code: "timeout",
      error: expect.any(String),
    })
    expect(request?.signal.aborted).toBe(true)
    expect(remote.close).toHaveBeenCalledOnce()
  })

  it("refuses a stream the host returns after its callback's deadline passed", async ({ onTestFinished }) => {
    const remote = peer()
    let now = 0n
    const rt = streamRuntime({
      open: () => {
        now = 1n
        return Promise.resolve(remote.connection)
      },
    })
    onTestFinished(() => rt.dispose())
    const clock = await rt.runPromise(Clock.Clock)
    const callback = new Callback(1n, undefined, { ...clock, monotonicTimeNanosUnsafe: () => now })
    const state = await rt.runPromise(
      Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const control = (yield* ThreadSupervisor).control(thread.id)
        return (yield* atRest(thread, control, { learn: true, callback })).state
      }),
    )
    await expect(configured(state).open({ capability: "echo" })).resolves.toEqual(refused)
    expect(remote.close).toHaveBeenCalledOnce()
  })
})
