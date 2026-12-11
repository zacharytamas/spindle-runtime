import { describe, expect, it } from "@effect/vitest"
import { Effect, ManagedRuntime } from "effect"
import { vi } from "vitest"
import { gate } from "#conformance/scenarios/harness.ts"
import type { RuntimeStreamHost, RuntimeStreamHostOpenRequest } from "#runtime/execution/runtime-streams.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { freshState } from "#runtime/test/execution/code-fixtures.ts"
import { configured, peer, streamOptions } from "#runtime/test/execution/runtime-stream-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const runtime = (host: RuntimeStreamHost) => ManagedRuntime.make(makeLayer(treeSetup().setup, streamOptions(host)))
const remove = (id: string) =>
  ThreadSupervisor.use((s) => s.deleteThread(id, { streams: { quiesce: () => Effect.void } })).pipe(
    Effect.timeout("3 seconds"),
  )

describe("RuntimeStreams.open", () => {
  it("distinguishes an omitted capability from an unavailable host", async ({ onTestFinished }) => {
    const state = await Effect.runPromise(freshState.pipe(Effect.provide(treeSetup().layer)))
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
        signal.addEventListener("abort", fenced.release, { once: true })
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
      expect(atPurge).toEqual([])
      release.release()
      await expect(pending).resolves.toMatchObject({ ok: false, error: expect.any(String) })
      await expect(deletion).resolves.toEqual([state.threadId])
      expect(atPurge).toEqual([1])
      expect(remote.close).toHaveBeenCalledOnce()
    } finally {
      release.release()
      purge.mockRestore()
    }
  })
})
