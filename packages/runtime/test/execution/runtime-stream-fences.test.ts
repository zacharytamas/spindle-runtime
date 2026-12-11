import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { vi } from "vitest"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { freshState } from "#runtime/test/execution/code-fixtures.ts"
import { classify, family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import {
  configured,
  connect,
  peer,
  removeThread,
  settledSoon,
  streamRuntime,
} from "#runtime/test/execution/runtime-stream-fixtures.ts"

const refused = { ok: false, code: "refused", error: expect.any(String) }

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

  it.for(["disconnect", "close"] as const)(
    "screens the host's %s reason that a relayed stream would show its caller",
    async (edge, { onTestFinished }) => {
      const value = "stream-reason-48211"
      const reason = (text: string) => `${edge} near ${text}`
      const hostOf = (text: string) =>
        peer({
          close: () => {
            if (edge === "close") {
              throw new Error(reason(text))
            }
          },
        })
      const plain = hostOf("plain")
      const secret = hostOf(value)
      const open = vi
        .fn<() => Promise<typeof plain.connection>>()
        .mockResolvedValueOnce(plain.connection)
        .mockResolvedValueOnce(secret.connection)
      const rt = streamRuntime({ open })
      onTestFinished(() => rt.dispose())
      const { live, own } = await rt.runPromise(family)
      const end = async (remote: ReturnType<typeof peer>, text: string) => {
        const stream = await connect(live)
        const writer = stream.writable.getWriter()
        const ending = [stream.readable.getReader().read(), edge === "close" ? writer.close() : writer.closed]
        if (edge === "disconnect") {
          remote.disconnect(reason(text))
        }
        return { closed: await stream.closed, rejections: await Promise.allSettled(ending) }
      }
      const shown = { status: "rejected", reason: { message: "The execution host ended the stream" } }
      await expect(end(plain, "plain")).resolves.toMatchObject({
        closed: { ok: false, error: reason("plain") },
        rejections: [shown, shown],
      })
      await classify(own, value)
      await expect(end(secret, value)).resolves.toMatchObject({
        closed: { ok: false, error: "The execution host ended the stream with a reason this handle may not see" },
        rejections: [shown, shown],
      })
    },
  )

  it("ends a thread's streams at the deletion mark, before any wait", async ({ onTestFinished }) => {
    const remote = peer()
    const rt = streamRuntime(remote.host)
    onTestFinished(() => rt.dispose())
    const state = await rt.runPromise(freshState)
    const stream = await connect(state)
    const store = await rt.runPromise(ThreadStore)
    const { markDeletion } = store
    // An interrupt that arrives during the mark takes effect once the mark's uninterruptible block ends, before the waits.
    vi.spyOn(store, "markDeletion").mockImplementation((...args) =>
      Effect.tap(markDeletion(...args), () => Effect.withFiber((fiber) => Effect.sync(() => fiber.interruptUnsafe()))),
    )
    const exit = await rt.runPromiseExit(removeThread(state.threadId))
    expect(Exit.hasInterrupts(exit)).toBe(true)
    await expect(settledSoon(stream.closed)).resolves.toEqual({ ok: false, error: "The thread is being deleted" })
  })

  it("ends open streams and pending opens when the supervisor shuts down", async () => {
    const remote = peer()
    const late = peer()
    const pendingHost = Promise.withResolvers<typeof late.connection>()
    const open = vi
      .fn<() => Promise<typeof remote.connection>>()
      .mockResolvedValueOnce(remote.connection)
      .mockReturnValueOnce(pendingHost.promise)
    const rt = streamRuntime({ open })
    const state = await rt.runPromise(freshState)
    const stream = await connect(state)
    const pending = configured(state).open({ capability: "slow" })
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    const closing = rt.dispose()
    try {
      await expect(settledSoon(stream.closed)).resolves.toEqual({ ok: false, error: "Spindle is shutting down" })
      await expect(settledSoon(pending)).resolves.toEqual({ ...refused, error: "Spindle is shutting down" })
    } finally {
      pendingHost.resolve(late.connection)
      await closing
    }
    expect(late.close).toHaveBeenCalledOnce()
  })
})
