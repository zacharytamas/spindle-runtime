import { describe, expect, it } from "@effect/vitest"
import { Effect, ManagedRuntime } from "effect"
import { vi } from "vitest"
import { gate } from "#conformance/scenarios/harness.ts"
import { Callback } from "#runtime/execution/callback.ts"
import type { RuntimeStreamHost, RuntimeStreamHostOpenRequest } from "#runtime/execution/runtime-streams.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { freshState } from "#runtime/test/execution/code-fixtures.ts"
import { configured, connect, peer, streamOptions } from "#runtime/test/execution/runtime-stream-fixtures.ts"
import { childHandle, seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const runtime = (host: RuntimeStreamHost) => ManagedRuntime.make(makeLayer(treeSetup().setup, streamOptions(host)))
const remove = (id: string) =>
  ThreadSupervisor.use((s) => s.deleteThread(id, { streams: { quiesce: () => Effect.void } })).pipe(
    Effect.timeout("3 seconds"),
  )

describe("RuntimeStreams.open", () => {
  it("distinguishes an omitted capability from an unavailable host", async ({ onTestFinished }) => {
    const defaults = ManagedRuntime.make(treeSetup().layer)
    onTestFinished(() => defaults.dispose())
    const state = await defaults.runPromise(freshState)
    expect("runtimeStreams" in state).toBe(false)
    expect(state.runtimeStreams).toBeUndefined()

    const offline = { ok: false, code: "unavailable", error: "workstation offline" } as const
    const open = vi.fn<() => Promise<typeof offline>>().mockResolvedValue(offline)
    const rt = runtime({ open })
    onTestFinished(() => rt.dispose())
    const streams = configured(await rt.runPromise(freshState))
    await expect(streams.open({ capability: "workstation" })).resolves.toEqual(offline)
    expect(open).toHaveBeenCalledOnce()
  })

  it("passes opaque fields to the host and returns its refusal without a stream", async ({ onTestFinished }) => {
    const denied = { ok: false, code: "refused", error: "host policy" } as const
    const open = vi.fn<() => Promise<typeof denied>>().mockResolvedValue(denied)
    const rt = runtime({ open })
    onTestFinished(() => rt.dispose())
    const owner = "key:artist"
    const { id } = await rt.runPromise(createThread("assistant", { owner }))
    const streams = configured(await rt.runPromise(stateAtRest(id)))
    const request = {
      capability: "  CUSTOM:mix/🎵  ",
      metadata: { ["__proto__"]: "opaque", profile: { channels: [2, 0, null] }, owner: "metadata" },
      timeoutMs: 1234,
    }
    const result = await streams.open(request)
    expect(open).toHaveBeenCalledExactlyOnceWith({ ...request, owner, threadId: id, signal: expect.any(AbortSignal) })
    expect(result).toEqual(denied)
    expect("stream" in result).toBe(false)
  })

  it("times out a pending open and disposes the late stream once", async ({ onTestFinished }) => {
    const remote = peer()
    const release = gate()
    const disposed = gate()
    remote.close.mockImplementation(disposed.release)
    const open = vi.fn<() => Promise<typeof remote.connection>>(async () => {
      await release.opened
      return remote.connection
    })
    const rt = runtime({ open })
    onTestFinished(() => rt.dispose())
    const streams = configured(await rt.runPromise(freshState))
    try {
      const result = await Effect.runPromise(
        Effect.promise(() => streams.open({ capability: "slow", timeoutMs: 20 })).pipe(Effect.timeout("2 seconds")),
      )
      expect(open).toHaveBeenCalledOnce()
      expect(result).toEqual({ ok: false, code: "timeout", error: expect.any(String) })
    } finally {
      release.release()
    }
    await disposed.opened
    expect(remote.close).toHaveBeenCalledOnce()
  })

  it("fences a pending open and disposes its late stream before deleteTree purges", async ({ onTestFinished }) => {
    const remote = peer()
    const entered = gate()
    const fenced = gate()
    const release = gate()
    const rt = runtime({
      open: async ({ signal }: RuntimeStreamHostOpenRequest) => {
        signal.addEventListener("abort", () => fenced.release(), { once: true })
        entered.release()
        await release.opened
        return remote.connection
      },
    })
    onTestFinished(() => rt.dispose())
    const state = await rt.runPromise(freshState)
    const store = await rt.runPromise(ThreadStore)
    const { purgeDeletion } = store
    const atPurge: number[] = []
    const purge = vi.spyOn(store, "purgeDeletion").mockImplementation((...args) => {
      atPurge.push(remote.close.mock.calls.length)
      return purgeDeletion(...args)
    })
    try {
      const pending = configured(state).open({ capability: "slow" })
      await expect(Promise.race([entered.opened, pending])).resolves.toBeUndefined()
      const deletion = rt.runPromise(remove(state.threadId))
      await expect(Promise.race([fenced.opened, deletion])).resolves.toBeUndefined()
      const marked = await rt.runPromise(store.getThread(state.threadId))
      expect(marked.deletingAt).toEqual(expect.any(Number))
      expect(atPurge).toEqual([])
      release.release()
      const result = await pending
      expect(result).toEqual({
        ok: false,
        code: expect.stringMatching(/^(?:refused|unavailable|timeout)$/u),
        error: expect.any(String),
      })
      await expect(deletion).resolves.toEqual([state.threadId])
      expect(atPurge).toEqual([1])
      expect(remote.close).toHaveBeenCalledOnce()
    } finally {
      release.release()
      purge.mockRestore()
    }
  })
})

const outcomeNow = <A>(promise: Promise<A>) => Promise.race([promise, Promise.resolve("pending")])

describe("RuntimeByteStream", () => {
  it("preserves byte order both ways and waits for EOF after writable half-close", async ({ onTestFinished }) => {
    const received: number[] = []
    const finish = vi.fn<() => void>()
    const remote = peer({
      write: (chunk) => {
        for (const byte of chunk) {
          received.push(byte)
        }
      },
      close: finish,
    })
    const rt = runtime(remote.host)
    onTestFinished(() => rt.dispose())
    const stream = await connect(await rt.runPromise(freshState))
    const writer = stream.writable.getWriter()
    const chunks = [Uint8Array.of(255, 0), Uint8Array.of(7, 8, 9).subarray(1), Uint8Array.of(1)]
    await Promise.all(chunks.map((chunk) => writer.write(chunk)))
    writer.releaseLock()
    await stream.writable.close()
    expect(received).toEqual([255, 0, 8, 9, 1])
    expect(finish).toHaveBeenCalledOnce()
    await expect(outcomeNow(stream.closed)).resolves.toBe("pending")

    const source = await remote.source
    const bytes = new Response(stream.readable).arrayBuffer()
    source.enqueue(Uint8Array.of(1, 2))
    source.enqueue(Uint8Array.of(3, 4, 5).subarray(0, 2))
    source.enqueue(Uint8Array.of(255))
    source.close()
    expect(new Uint8Array(await bytes)).toEqual(Uint8Array.of(1, 2, 3, 4, 255))
    await expect(stream.closed).resolves.toEqual({ ok: true })
    stream.close("after EOF")
    await expect(stream.closed).resolves.toEqual({ ok: true })
  })

  it("reports a failed final write after remote EOF", async ({ onTestFinished }) => {
    const remote = peer({
      write: () => {
        throw new Error("final write failed")
      },
    })
    const rt = runtime(remote.host)
    onTestFinished(() => rt.dispose())
    const stream = await connect(await rt.runPromise(freshState))
    const source = await remote.source
    source.close()
    await expect(stream.readable.getReader().read()).resolves.toMatchObject({ done: true })
    await expect(outcomeNow(stream.closed)).resolves.toBe("pending")
    const writer = stream.writable.getWriter()
    await expect(writer.write(Uint8Array.of(42))).rejects.toThrow("final write failed")
    await expect(stream.closed).resolves.toEqual({ ok: false, error: expect.stringContaining("final write failed") })
  })

  it("settles concurrent closes once with the first reason", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = runtime(remote.host)
    onTestFinished(() => rt.dispose())
    const stream = await connect(await rt.runPromise(freshState))
    const start = gate()
    const close = async (reason: string) => {
      await start.opened
      stream.close(reason)
    }
    const closing = Promise.all([close("first"), close("second")])
    start.release()
    await closing
    await expect(outcomeNow(stream.closed)).resolves.toEqual({ ok: false, error: "first" })
    expect(remote.close).toHaveBeenCalledExactlyOnceWith("first")
    expect(remote.cancel).toHaveBeenCalledOnce()
    expect(remote.abort).toHaveBeenCalledOnce()
  })

  it("reports failure and cancels the peer on writable abort", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = runtime(remote.host)
    onTestFinished(() => rt.dispose())
    const stream = await connect(await rt.runPromise(freshState))
    await stream.writable.abort("interrupted")
    await expect(outcomeNow(stream.closed)).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("interrupted"),
    })
    expect(remote.abort).toHaveBeenCalledOnce()
    expect(remote.cancel).toHaveBeenCalledOnce()
    expect(remote.close).toHaveBeenCalledOnce()
  })
})

const relayed = (signal: AbortSignal) =>
  Effect.gen(function* () {
    const parent = yield* createThread("assistant")
    const child = yield* seedChild(parent.id)
    const { state } = yield* atRest(parent, (yield* ThreadSupervisor).control(parent.id), {
      learn: true,
      chain: [{ threadId: parent.id, origin: external, run: { signal, track: () => () => {} } }],
    })
    return yield* Effect.promise(() => childHandle(state, child.id))
  })

const withCallback = (callback: Callback) =>
  Effect.gen(function* () {
    const thread = yield* createThread("assistant")
    const control = (yield* ThreadSupervisor).control(thread.id)
    return (yield* atRest(thread, control, { learn: true, callback })).state
  })

describe("locked runtime streams", () => {
  it.for(["host disconnect", "termination", "deletion", "callback expiry", "relayed chain abort"] as const)(
    "aborts both idle locks immediately on %s",
    async (edge, { onTestFinished }) => {
      const remote = peer()
      const rt = runtime(remote.host)
      onTestFinished(() => rt.dispose())
      const chain = new AbortController()
      const callback = new Callback()
      const local = edge === "callback expiry" ? withCallback(callback) : freshState
      const state = await rt.runPromise(edge === "relayed chain abort" ? relayed(chain.signal) : local)
      const stream = await connect(state)
      const reader = stream.readable.getReader()
      const writer = stream.writable.getWriter()
      const locks = Promise.allSettled([reader.closed, writer.closed])
      try {
        await expect(outcomeNow(stream.closed)).resolves.toBe("pending")
        if (edge === "host disconnect") {
          remote.disconnect("host gone")
        } else if (edge === "termination") {
          await state.terminate()
        } else if (edge === "deletion") {
          await rt.runPromise(remove(state.threadId))
        } else if (edge === "callback expiry") {
          callback.expire()
        } else {
          chain.abort()
        }
        const failure = expect.any(String)
        const error = edge === "host disconnect" ? "host gone" : failure
        await expect(outcomeNow(stream.closed)).resolves.toEqual({ ok: false, error })
        await expect(outcomeNow(locks)).resolves.toMatchObject([{ status: "rejected" }, { status: "rejected" }])
        expect(remote.close).toHaveBeenCalledOnce()
      } finally {
        reader.releaseLock()
        writer.releaseLock()
      }
    },
  )
})
