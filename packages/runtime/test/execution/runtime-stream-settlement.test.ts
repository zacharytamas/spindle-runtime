import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { vi } from "vitest"
import { gate, sleep } from "#conformance/scenarios/harness.ts"
import { Callback } from "#runtime/execution/callback.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { freshState } from "#runtime/test/execution/code-fixtures.ts"
import {
  configured,
  connect,
  peer,
  removeThread,
  settledSoon,
  streamRuntime,
} from "#runtime/test/execution/runtime-stream-fixtures.ts"

// Records whether each onEnd listener that a callback registers while armed has been unlinked.
const watchOnEnd = (callback: Callback) => {
  const onEnd = callback.onEnd.bind(callback)
  const links: { unlinked: boolean }[] = []
  let armed = false
  vi.spyOn(callback, "onEnd").mockImplementation((listener) => {
    const unlink = onEnd(listener)
    if (!armed) {
      return unlink
    }
    const link = { unlinked: false }
    links.push(link)
    return () => {
      link.unlinked = true
      unlink()
    }
  })
  return {
    arm: () => {
      armed = true
    },
    linked: () => links.filter((link) => !link.unlinked).length,
  }
}

describe("runtime stream host events", () => {
  it.for(["readable", "writable"] as const)(
    "settles a host %s error while both locks are idle and unlinks the owner",
    async (side, { onTestFinished }) => {
      const sink = Promise.withResolvers<WritableStreamDefaultController>()
      const remote = peer({ start: sink.resolve })
      const rt = streamRuntime(remote.host)
      onTestFinished(() => rt.dispose())
      const callback = new Callback()
      const links = watchOnEnd(callback)
      const state = await rt.runPromise(
        Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const control = (yield* ThreadSupervisor).control(thread.id)
          return (yield* atRest(thread, control, { learn: true, callback })).state
        }),
      )
      links.arm()
      const stream = await connect(state)
      const reader = stream.readable.getReader()
      const writer = stream.writable.getWriter()
      const locks = Promise.allSettled([reader.closed, writer.closed])
      expect(links.linked()).toBe(1)
      const failure = new Error(`host ${side} failed`)
      if (side === "readable") {
        ;(await remote.source).error(failure)
      } else {
        ;(await sink.promise).error(failure)
      }
      await expect(settledSoon(stream.closed)).resolves.toEqual({ ok: false, error: `host ${side} failed` })
      await expect(settledSoon(locks)).resolves.toMatchObject([{ status: "rejected" }, { status: "rejected" }])
      expect(links.linked()).toBe(0)
      expect(remote.close).toHaveBeenCalledOnce()
    },
  )

  it("settles ok after a half-close and an empty remote EOF with no read after it", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const stream = await connect(await rt.runPromise(freshState))
    const reader = stream.readable.getReader()
    await stream.writable.close()
    ;(await remote.source).close()
    await expect(settledSoon(stream.closed)).resolves.toEqual({ ok: true })
    await expect(settledSoon(reader.closed)).resolves.toBeUndefined()
  })

  it("delivers the final chunk and settles ok with no read after it", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const stream = await connect(await rt.runPromise(freshState))
    const source = await remote.source
    source.enqueue(Uint8Array.of(98))
    source.enqueue(Uint8Array.of(99))
    source.close()
    const reader = stream.readable.getReader()
    await expect(reader.read()).resolves.toEqual({ done: false, value: Uint8Array.of(98) })
    await expect(reader.read()).resolves.toEqual({ done: false, value: Uint8Array.of(99) })
    await stream.writable.close()
    await expect(settledSoon(stream.closed)).resolves.toEqual({ ok: true })
    await expect(settledSoon(reader.closed)).resolves.toBeUndefined()
  })
})

describe("runtime stream aborts and writes in flight", () => {
  it("settles at once on an abort during a blocked write and fails that write", async ({ onTestFinished }) => {
    const entered = gate()
    const release = gate()
    const remote = peer({
      write: async () => {
        entered.release()
        await release.opened
      },
    })
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const stream = await connect(await rt.runPromise(freshState))
    const writer = stream.writable.getWriter()
    const written = writer.write(Uint8Array.of(1)).then(
      () => "fulfilled",
      () => "rejected",
    )
    await entered.opened
    const aborting = writer.abort("stop")
    await expect(settledSoon(stream.closed)).resolves.toEqual({ ok: false, error: "stop" })
    release.release()
    await expect(written).resolves.toBe("rejected")
    await aborting
  })

  it("never settles ok when the half-close after remote EOF is aborted", async ({ onTestFinished }) => {
    const entered = gate()
    const release = gate()
    const remote = peer({
      close: async () => {
        entered.release()
        await release.opened
      },
    })
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const stream = await connect(await rt.runPromise(freshState))
    ;(await remote.source).close()
    await expect(stream.readable.getReader().read()).resolves.toMatchObject({ done: true })
    const writer = stream.writable.getWriter()
    const closing = writer.close()
    await entered.opened
    const aborting = writer.abort("stop")
    await expect(settledSoon(stream.closed)).resolves.toEqual({ ok: false, error: "stop" })
    release.release()
    const [closed] = await Promise.allSettled([closing, aborting])
    expect(closed.status).toBe("rejected")
    await expect(stream.closed).resolves.toEqual({ ok: false, error: "stop" })
  })

  it("holds a deletion until the host's write in flight settles", async ({ onTestFinished }) => {
    const entered = gate()
    const release = gate()
    const remote = peer({
      write: async () => {
        entered.release()
        await release.opened
      },
    })
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const state = await rt.runPromise(freshState)
    const stream = await connect(state)
    const writer = stream.writable.getWriter()
    const written = writer.write(Uint8Array.of(42)).then(
      () => "fulfilled",
      () => "rejected",
    )
    await entered.opened
    const deletion = rt.runPromise(removeThread(state.threadId))
    try {
      await expect(settledSoon(stream.closed)).resolves.toMatchObject({ ok: false })
      await expect(Promise.race([deletion, sleep(50).then(() => "waiting")])).resolves.toBe("waiting")
    } finally {
      release.release()
    }
    await expect(deletion).resolves.toEqual([state.threadId])
    await expect(written).resolves.toBe("rejected")
  })
})

describe("runtime stream host locks", () => {
  it("releases the host's reader and writer once the stream settles", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const stream = await connect(await rt.runPromise(freshState))
    expect([remote.connection.readable.locked, remote.connection.writable.locked]).toEqual([true, true])
    stream.close("done")
    await expect(stream.closed).resolves.toEqual({ ok: false, error: "done" })
    expect([remote.connection.readable.locked, remote.connection.writable.locked]).toEqual([false, false])
  })

  it("releases the reader and cancels the host's readable when its writable is already locked", async ({
    onTestFinished,
  }) => {
    const remote = peer()
    const held = remote.connection.writable.getWriter()
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const result = await configured(await rt.runPromise(freshState)).open({ capability: "echo" })
    expect(result).toEqual({ ok: false, code: "unavailable", error: expect.any(String) })
    expect(remote.connection.readable.locked).toBe(false)
    expect(remote.cancel).toHaveBeenCalledOnce()
    expect(remote.close).toHaveBeenCalledOnce()
    held.releaseLock()
  })
})
