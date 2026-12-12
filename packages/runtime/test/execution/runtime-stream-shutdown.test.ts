import { expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Function, Layer, Scope, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import { gate } from "#conformance/scenarios/harness.ts"
import { PlatformLive, platformName } from "#platform"
import { makeRuntimeStreams, runtimeStreamsOf } from "#runtime/execution/runtime-streams.ts"
import type { RuntimeStreamHost, RuntimeStreamHostOpenResult } from "#runtime/execution/runtime-streams.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { freshState } from "#runtime/test/execution/code-fixtures.ts"
import {
  configured,
  connect,
  peer,
  settledSoon,
  streamOptions,
} from "#runtime/test/execution/runtime-stream-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const blocked = () => {
  const entered = gate()
  const release = gate()
  const wait = () => {
    entered.release()
    return release.opened
  }
  return { wait, entered: entered.opened, release: release.release }
}

const gatedHost = () => {
  const write = blocked()
  const close = blocked()
  const opening = blocked()
  const writing = peer({ write: write.wait })
  const closing = peer({ close: close.wait })
  const late = peer()
  const open = vi
    .fn<RuntimeStreamHost["open"]>()
    .mockResolvedValueOnce(writing.connection)
    .mockResolvedValueOnce(closing.connection)
    .mockImplementationOnce(async () => {
      await opening.wait()
      return late.connection
    })
  const release = (except?: string) => {
    for (const [name, operation] of Object.entries({ write, close, open: opening })) {
      if (name !== except) {
        operation.release()
      }
    }
  }
  return {
    open,
    writing,
    closing,
    late,
    release,
    entered: Promise.all([write.entered, close.entered, opening.entered]),
  }
}

const ended = { ok: false, error: "Spindle is shutting down" }
const refused = { ...ended, code: "refused" }

for (const held of ["none", "write", "close", "open"] as const) {
  const title =
    held === "none"
      ? "finishes as soon as all host work drains"
      : `bounds a stalled host ${held} by the shared five-second grace period`

  it.effect(`supervisor shutdown ${title}`, () =>
    Effect.gen(function* () {
      const host = gatedHost()
      const scope = yield* Scope.fork(yield* Effect.scope)
      const services = yield* Layer.buildWithScope(makeLayer(treeSetup().setup, streamOptions(host)), scope)
      const state = yield* Effect.provideContext(freshState, services)
      const other = yield* Effect.provideContext(freshState, services)
      const writing = yield* Effect.promise(() => connect(state))
      const closing = yield* Effect.promise(() => connect(other))
      const operations = Promise.allSettled([
        writing.writable.getWriter().write(Uint8Array.of(1)),
        closing.writable.close(),
      ])
      const { open } = configured(state)
      const pending = open({ capability: "slow" })
      const admission = () => Effect.promise(() => settledSoon(open({ capability: "new" })))
      try {
        expect(yield* Effect.promise(() => settledSoon(host.entered))).not.toBe("pending")
        const shutdown = yield* Effect.forkChild(Scope.close(scope, Exit.void))
        const outcomes = Promise.all([writing.closed, closing.closed, pending])
        expect(yield* Effect.promise(() => settledSoon(outcomes))).toEqual([ended, ended, refused])
        expect(host.open.mock.calls[2]?.[0].signal.aborted).toBe(true)
        expect(yield* admission()).toEqual(refused)
        yield* TestClock.adjust(4000)
        expect(shutdown.pollUnsafe()).toBeUndefined()
        host.release(held)
        yield* TestClock.adjust(0)
        if (held !== "none") {
          yield* TestClock.adjust(999)
          expect(shutdown.pollUnsafe()).toBeUndefined()
          yield* TestClock.adjust(1)
        }
        // Observe completion before releasing the last gate, even on the unbounded implementation.
        expect.soft(shutdown.pollUnsafe()).toEqual(Exit.void)
        expect(yield* admission()).toEqual(refused)
        expect(host.open).toHaveBeenCalledTimes(3)
        host.release()
        yield* TestClock.withLive(Effect.timeout(Fiber.join(shutdown), "1 second"))
      } finally {
        host.release()
      }
      expect(yield* Effect.promise(() => settledSoon(operations))).toMatchObject([
        { status: "rejected" },
        { status: "rejected" },
      ])
      yield* Effect.promise(() => vi.waitFor(() => expect(host.late.close).toHaveBeenCalledOnce()))
      for (const remote of [host.writing, host.closing, host.late]) {
        expect(remote.close).toHaveBeenCalledExactlyOnceWith(ended.error)
      }
      expect(host.late.cancel).toHaveBeenCalledOnce()
      expect(host.late.abort).toHaveBeenCalledOnce()
    }),
  )
}

it.effect("deletion still waits for an in-flight host write after the shutdown grace period", () => {
  const write = blocked()
  const remote = peer({ write: write.wait })
  return Effect.gen(function* () {
    const state = yield* freshState
    const stream = yield* Effect.promise(() => connect(state))
    const result = Promise.allSettled([stream.writable.getWriter().write(Uint8Array.of(42))])
    try {
      expect(yield* Effect.promise(() => settledSoon(write.entered))).not.toBe("pending")
      const supervisor = yield* ThreadSupervisor
      const deletion = yield* Effect.forkChild(
        supervisor.deleteThread(state.threadId, { streams: { quiesce: () => Effect.void } }),
      )
      expect(yield* Effect.promise(() => settledSoon(stream.closed))).toMatchObject({ ok: false })
      yield* TestClock.adjust("6 seconds")
      expect(deletion.pollUnsafe()).toBeUndefined()
      write.release()
      expect(yield* TestClock.withLive(Effect.timeout(Fiber.join(deletion), "1 second"))).toEqual([state.threadId])
      expect(yield* Effect.promise(() => settledSoon(result))).toMatchObject([{ status: "rejected" }])
    } finally {
      write.release()
    }
  }).pipe(Effect.provide(makeLayer(treeSetup().setup, streamOptions(remote.host))))
})

const available = () => Promise.resolve({ terminated: null, deletingAt: null, purgedAt: null })
const owner = { threadId: "thread", owner: null, callbacks: [] }

it.effect("direct disposal waits for tracked work even without an earlier close", () =>
  Effect.gen(function* () {
    const registry = makeRuntimeStreams({ open: () => Promise.withResolvers<never>().promise }, available)
    const release = registry.track("thread", Function.constVoid)
    const shutdown = yield* Effect.forkChild(registry.dispose)
    try {
      yield* TestClock.adjust(4999)
      expect(shutdown.pollUnsafe()).toBeUndefined()
    } finally {
      release()
    }
    yield* TestClock.adjust(0)
    expect(shutdown.pollUnsafe()).toEqual(Exit.void)
  }),
)

it.effect("the shutdown grace period ends on the monotonic clock when the wall clock is set back", () =>
  Effect.gen(function* () {
    const registry = makeRuntimeStreams({ open: () => Promise.withResolvers<never>().promise }, available)
    const release = registry.track("thread", Function.constVoid)
    try {
      yield* registry.close
      yield* TestClock.adjust("1 second")
      // The wall clock goes back ten seconds, and the monotonic clock does not.
      yield* TestClock.setTime(-9000)
      const shutdown = yield* Effect.forkChild(Effect.uninterruptible(registry.dispose))
      yield* TestClock.adjust(3999)
      expect(shutdown.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust(1)
      expect(shutdown.pollUnsafe()).toEqual(Exit.void)
    } finally {
      release()
    }
  }),
)

it.effect("a deletion still waits for an unanswered open until its deadline after the grace period ends", () => {
  const remote = peer()
  const entered = gate()
  const answer = Promise.withResolvers<RuntimeStreamHostOpenResult>()
  const registry = makeRuntimeStreams(
    {
      open: () => {
        entered.release()
        return answer.promise
      },
    },
    available,
  )
  return Effect.gen(function* () {
    const opening = runtimeStreamsOf(registry, Function.constVoid, owner).open({ capability: "slow", timeoutMs: 1000 })
    yield* Effect.promise(() => entered.opened)
    const deletion = yield* Effect.forkChild(registry.quiesce(new Set(["thread"])))
    expect(yield* Effect.promise(() => opening)).toMatchObject({ ok: false, code: "refused" })
    const shutdown = yield* Effect.forkChild(Effect.uninterruptible(registry.dispose))
    yield* TestClock.adjust("5 seconds")
    expect(shutdown.pollUnsafe()).toEqual(Exit.void)
    expect(deletion.pollUnsafe()).toBeUndefined()
    yield* TestClock.withLive(Effect.timeout(Fiber.join(deletion), "3 seconds"))
    answer.resolve(remote.connection)
    yield* Effect.promise(() => vi.waitFor(() => expect(remote.close).toHaveBeenCalledOnce()))
    expect(remote.cancel).toHaveBeenCalledOnce()
    expect(remote.abort).toHaveBeenCalledOnce()
  }).pipe(Effect.ensuring(Effect.sync(() => answer.resolve({ ok: false, error: "ended" }))))
})

const exitPeer = new URL("stream-exit-peer.ts", import.meta.url).pathname

it.live(
  "a process whose only work left is an unanswered open exits when the shutdown grace period ends",
  () =>
    Effect.gen(function* () {
      const child = yield* ChildProcess.make(platformName, ["--conditions=spindle-source", exitPeer], {
        extendEnv: true,
        env: { NODE_NO_WARNINGS: "1" },
      })
      const result = yield* Effect.all(
        {
          code: child.exitCode.pipe(Effect.map(Number)),
          out: Stream.mkString(Stream.decodeText(child.stdout)),
          err: Stream.mkString(Stream.decodeText(child.stderr)),
        },
        { concurrency: 3 },
      ).pipe(Effect.timeout("15 seconds"))
      expect(result.code, result.err).toBe(0)
      expect(JSON.parse(result.out)).toEqual({ ok: false, code: "refused", error: "Spindle is shutting down" })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  30_000,
)
