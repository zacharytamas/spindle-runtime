import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { LockTimeoutError, SqlError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { gate, sleep } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { RecordedRequest } from "#conformance/ScriptedProvider.ts"
import { watching } from "#runtime/execution/blocking.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { collectGarbage } from "#runtime/scripts/collect-garbage.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { pending, pendingWake, polls } from "#runtime/test/execution/durable-work-fixtures.ts"
import { row, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

// The lead model answers "ack: <last user text>". A text "wait:<name>" holds its model call until the test releases
// that name, and says when it entered.
const gates = () => {
  const named = new Map<string, { entered: ReturnType<typeof gate>; leave: ReturnType<typeof gate> }>()
  return (name: string) => {
    const known = named.get(name) ?? { entered: gate(), leave: gate() }
    named.set(name, known)
    return known
  }
}
const lastText = (request: RecordedRequest) => {
  const content = request.messages.at(-1)?.content
  return typeof content === "string" ? content : ""
}
const routed = (named: ReturnType<typeof gates>) => async (request: RecordedRequest) => {
  const text = lastText(request)
  const name = /^wait:(?<name>.+)$/u.exec(text)?.groups?.name
  if (name !== undefined) {
    named(name).entered.release()
    await named(name).leave.opened
  }
  return { text: `ack: ${text}` }
}
const gatedTree = (named: ReturnType<typeof gates>) =>
  treeSetup({ byModel: { lead: { responses: Array.from({ length: 20 }, () => routed(named)) } } })

// A second supervisor over the same store, as another process on the same file.
const peer = (defaults: ExecutionOptions = {}) =>
  Effect.map(Layer.build(supervisorLayer(defaults)), (context) => Context.get(context, ThreadSupervisor))

const family = Effect.gen(function* () {
  const sql = yield* SqlClient
  const { id: root } = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
  const left = (yield* seedChild(root, "assistant")).id
  const right = (yield* seedChild(root, "assistant")).id
  yield* sql`UPDATE threads SET initialized_at=1 WHERE parent_id=${root}`
  yield* sql`UPDATE subagents SET parent_communication='explicit' WHERE reference IN (${left},${right})`
  return { root, left, right }
})

const replies = (id: string) =>
  SqlClient.use((sql) =>
    Effect.map(
      sql<{ content: string }>`SELECT content FROM messages WHERE thread_id=${id} AND role='assistant' ORDER BY seq`,
      (rows) => rows.map((message) => message.content),
    ),
  )
const entered = (named: ReturnType<typeof gates>, ...names: string[]) =>
  Effect.promise(() => Promise.all(names.map((name) => named(name).entered.opened)))
const queued = (id: string, content: string) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 1000; tries++) {
      if ((yield* pending(id)).some((entry) => entry.content === content)) {
        return
      }
      yield* Effect.yieldNow
    }
    return yield* Effect.die(new Error(`${content} never queued on ${id}`))
  })
const held = (id: string) => Effect.map(row(id), (thread) => thread?.work_held)

describe("fix round 1, the durable stop", () => {
  // Audit finding 2: the waiting sender's reclaim is a start, so a tree another holder's stop held leaves its entry.
  it.effect("item 2 a waiting sender on a tree another holder stopped returns its queued disposition", () => {
    const named = gates()
    return Effect.gen(function* () {
      const local = yield* ThreadSupervisor
      const other = yield* peer()
      const { root, left, right } = yield* family
      const leftRun = yield* Effect.forkChild(local.send(left, "wait:left"))
      // The turn cap ends the run with the waiter's entry still queued, so its sender reclaims the thread.
      const rightRun = yield* Effect.forkChild(other.send(right, "wait:right", { turnCap: 1 }))
      yield* entered(named, "left", "right")
      const waiter = yield* Effect.forkChild(other.send(right, "waiter"))
      yield* queued(right, "waiter")
      expect(yield* local.stopAll).toBe(true)
      const heldAtStop = yield* held(root)
      named("left").leave.release()
      named("right").leave.release()
      const delivery = yield* Fiber.join(waiter)
      yield* Fiber.join(leftRun)
      yield* Fiber.join(rightRun)
      expect({
        heldAtStop,
        stillQueued: delivery.stillQueued,
        pending: yield* pending(right),
        held: yield* held(root),
        replies: yield* replies(right),
      }).toEqual({
        heldAtStop: 1,
        stillQueued: true,
        pending: [{ content: "waiter", wake: 1 }],
        held: 1,
        replies: ["ack: wait:right"],
      })
    }).pipe(Effect.scoped, Effect.provide(gatedTree(named).layer))
  })

  // Audit finding 2: behind a live holder whose local provider serves the tree, the sender waits at the poll's pace
  // instead of retrying at once, and that holder delivers the entry with the provider it installed.
  it.effect("item 2 a sender behind a live foreign script holder waits for it without spinning", () => {
    const named = gates()
    const script = gatedTree(named)
    let reclaims = 0
    const counting = Layer.effect(
      RunStore,
      RunStore.use((store) =>
        Effect.succeed({
          ...store,
          claim: (...args: Parameters<typeof store.claim>) => {
            if (args[2] !== undefined && "seq" in args[2]) {
              reclaims++
            }
            return store.claim(...args)
          },
        }),
      ),
    ).pipe(Layer.provideMerge(inMemory))
    const installed = { text: "from the installed script" }
    return Effect.gen(function* () {
      const local = yield* ThreadSupervisor
      const other = yield* peer()
      const { left, right } = yield* family
      const running = yield* Effect.forkChild(local.send(left, "wait:left", { turnCap: 1 }))
      yield* entered(named, "left")
      const sender = yield* Effect.forkChild(local.send(left, "queued behind"))
      yield* queued(left, "queued behind")
      const provider = new ScriptedProvider([{ text: "pinned" }, installed, installed])
      yield* other.send(right, "pin the tree", { provider })
      named("left").leave.release()
      yield* Fiber.join(running)
      for (let tries = 0; tries < 200; tries++) {
        if (reclaims !== 0) {
          break
        }
        yield* Effect.yieldNow
      }
      for (let tries = 0; tries < 200; tries++) {
        yield* Effect.yieldNow
      }
      const beforePoll = reclaims
      yield* polls
      const delivery = yield* Fiber.join(sender)
      expect({
        beforePoll,
        status: delivery.status.state,
        pending: yield* pending(left),
        replies: (yield* replies(left)).at(-1),
      }).toStrictEqual({ beforePoll: 1, status: "idle", pending: [], replies: installed.text })
    }).pipe(Effect.scoped, Effect.provide(makeLayer(script.setup, { stores: counting })))
  })

  // Audit finding 3: a human send from another process clears the hold, and this process's scan then starts the work.
  it.effect("item 3 a hold that another process's send cleared lets this process's scan start the tree's work", () => {
    const named = gates()
    return Effect.gen(function* () {
      const local = yield* ThreadSupervisor
      const { root, left } = yield* family
      const running = yield* Effect.forkChild(local.send(root, "wait:root"))
      yield* entered(named, "root")
      expect(yield* local.stopAll).toBe(true)
      named("root").leave.release()
      yield* Fiber.join(running)
      yield* Effect.scoped(Effect.flatMap(peer(), (other) => other.send(root, "resume from elsewhere")))
      const cleared = yield* held(root)
      yield* pendingWake(left, "committed elsewhere")
      yield* polls
      yield* settled(left)
      expect({ cleared, pending: yield* pending(left), replies: yield* replies(left) }).toStrictEqual({
        cleared: 0,
        pending: [],
        replies: ["ack: committed elsewhere"],
      })
    }).pipe(Effect.provide(gatedTree(named).layer))
  })

  // Audit finding 4: opening a tree is not stopping it.
  it.effect("item 4 a stop holds the root of the run it stopped and not another root this process opened", () => {
    const named = gates()
    return Effect.gen(function* () {
      const local = yield* ThreadSupervisor
      const threads = yield* ThreadStore
      const opened = (yield* threads.createThread({ agentId: "assistant" })).id
      const stopped = (yield* threads.createThread({ agentId: "assistant" })).id
      local.control(opened)
      const running = yield* Effect.forkChild(local.send(stopped, "wait:stopped"))
      yield* entered(named, "stopped")
      expect(yield* local.stopAll).toBe(true)
      const roots = { opened: yield* held(opened), stopped: yield* held(stopped) }
      named("stopped").leave.release()
      yield* Fiber.join(running)
      expect(roots).toStrictEqual({ opened: 0, stopped: 1 })
    }).pipe(Effect.provide(gatedTree(named).layer))
  })

  // Audit finding 5: a child whose first claim died is recovered, and the stopping process starts it again for its own
  // live, unanswered wait, under the hold its stop wrote.
  it.effect("item 5 after recovery the stopping supervisor starts the child of its own live unanswered wait", () => {
    const named = gates()
    const fixture = treeSetup({
      byModel: {
        lead: { responses: [routed(named)] },
        asker: { responses: [{ text: "child answer" }] },
      },
    })
    return Effect.gen(function* () {
      const local = yield* ThreadSupervisor
      const sql = yield* SqlClient
      const runs = yield* RunStore
      const { id: root } = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
      const child = (yield* seedChild(root)).id
      yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child}`
      const running = yield* Effect.forkChild(local.send(root, "wait:parent"))
      yield* entered(named, "parent")
      const [run] = yield* sql<{ flow_id: string }>`SELECT flow_id FROM threads WHERE id=${root}`
      const [entry] = yield* sql<{ seq: number }>`INSERT INTO queue(thread_id,kind,payload,queued_at,wake)
        VALUES(${child},'message','{"role":"user","content":"assignment"}',0,1) RETURNING seq`
      yield* sql`INSERT INTO subagent_waits(wait_id,child,origin_flow,entry_seq,secret_names)
        VALUES('fix-round-wait',${child},${run?.flow_id ?? ""},${entry?.seq ?? 0},'[]')`
      const after = yield* watching(
        { waitId: "fix-round-wait" } as Parameters<typeof watching>[0],
        child,
        Effect.gen(function* () {
          yield* sql`INSERT INTO holders(id,pid) VALUES('dead-holder',2147483646)`
          yield* runs.claimStart(child, { holder: "dead-holder", flowId: "dead-flow" })
          expect(yield* local.stopAll).toBe(true)
          yield* polls
          yield* settled(child)
          return { held: yield* held(root), pending: yield* pending(child), replies: yield* replies(child) }
        }),
      )
      named("parent").leave.release()
      yield* Fiber.join(running)
      expect(after).toStrictEqual({ held: 1, pending: [], replies: ["child answer"] })
    }).pipe(Effect.provide(fixture.layer))
  })

  // Audit finding 6: the hold is written before the stop returns. A lock another connection keeps past the busy
  // timeout is retried, and a hold that still cannot be written fails the stop, which holds nothing.
  for (const failures of [1, 3]) {
    it.effect(
      `item 6 a stop whose hold write is busy ${failures === 1 ? "once retries it" : "every time fails"}`,
      () => {
        const named = gates()
        let busy = failures
        const lockTimeout = new SqlError({ reason: new LockTimeoutError({ cause: "database is locked" }) })
        const flaky = Layer.effect(
          RunStore,
          RunStore.use((store) =>
            Effect.succeed({
              ...store,
              holdTrees: (threadIds: readonly string[]) =>
                Effect.suspend(() => (busy-- > 0 ? Effect.fail(lockTimeout) : store.holdTrees(threadIds))),
            }),
          ),
        ).pipe(Layer.provideMerge(inMemory))
        return Effect.gen(function* () {
          const local = yield* ThreadSupervisor
          const { root, left } = yield* family
          const running = yield* Effect.forkChild(local.send(root, "wait:root"))
          yield* entered(named, "root")
          const stop = yield* Effect.forkChild(Effect.result(local.stopAll))
          yield* TestClock.adjust("1 second")
          const result = yield* Fiber.join(stop)
          const heldAfter = yield* held(root)
          named("root").leave.release()
          yield* Fiber.join(running)
          yield* pendingWake(left, "after the stop")
          yield* polls
          yield* settled(left)
          expect({
            result: result._tag === "Success" ? result.success : result.failure._tag,
            held: heldAfter,
            left: yield* pending(left),
          }).toEqual(
            failures === 1
              ? { result: true, held: 1, left: [{ content: "after the stop", wake: 1 }] }
              : { result: "HoldFailed", held: 0, left: [] },
          )
        }).pipe(Effect.provide(makeLayer(gatedTree(named).setup, { stores: flaky })))
      },
    )
  }
})

// Sends to the root with a secret set that only this send and its run hold, stops the run in its model call, and
// returns a weak reference to the set once the run has settled and the sender has returned.
const stoppedSend = (local: ThreadSupervisor["Service"], root: string, named: ReturnType<typeof gates>) =>
  Effect.gen(function* () {
    const secrets = new Set(["finding six secret"])
    const sender = yield* Effect.forkChild(local.send(root, "wait:stopped", { secrets }))
    yield* entered(named, "stopped")
    const stopped = yield* local.stopAll
    named("stopped").leave.release()
    yield* Fiber.join(sender)
    yield* settled(root)
    return { stopped, secrets: new WeakRef(secrets) }
  })

describe("quality review, what a stop keeps", () => {
  // Finding 6: a supervisor built with no registry runs a send whose call supplies one, so its poll takes nothing over.
  // The first Ctrl-C stops the send's run. Once that run settles, nothing in the supervisor reaches it, so the secret
  // set it ran with can be collected. Bun can hold a finished call's temporary reference through one collection, so the
  // test collects a few times while the supervisor is still live. A reference the supervisor keeps outlasts them all.
  it.effect("finding 6 a supervisor with no registry keeps no reference to a stopped run once it settles", () => {
    const named = gates()
    return Effect.gen(function* () {
      const local = yield* ThreadSupervisor
      const { id: root } = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
      const { stopped, secrets } = yield* stoppedSend(local, root, named)
      for (let pass = 0; pass < 10 && secrets.deref() !== undefined; pass += 1) {
        yield* Effect.promise(() => sleep(20))
        collectGarbage()
      }
      expect({ stopped, held: yield* held(root), collected: secrets.deref() === undefined }).toStrictEqual({
        stopped: true,
        held: 1,
        collected: true,
      })
    }).pipe(Effect.provide(makeLayer(gatedTree(named).setup, { ambientRegistry: false })))
  })
})
