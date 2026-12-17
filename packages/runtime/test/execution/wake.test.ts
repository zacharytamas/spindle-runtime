import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { gate } from "#conformance/scenarios/harness.ts"
import { PlatformLive, processId } from "#platform"
import { newSecrets } from "#runtime/execution/env.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { fixture } from "#runtime/test/cli/chat-process.ts"
import { query, setupWithPrefix, spawn, spindle, storeProbe, threadIn, until } from "#runtime/test/cli/processes.ts"
import {
  claimsOf,
  createChild,
  heldSend,
  invoke,
  rejecting,
  row,
  seedChild,
  selecting,
  settled,
  treeSetup,
} from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { claim, storedMessages } from "#runtime/test/store/contract-fixtures.ts"
import { sealedFor } from "#runtime/test/store/env-rows.ts"

it.effect(
  "decision 6 the creating supervisor initializes its child under its own flow before taking the first entry",
  () => {
    const entered = gate()
    const release = gate()
    const delivering = gate()
    const commit = gate()
    let history: unknown
    let active = false
    const hook = defineHook({
      id: "initialize",
      hook: "after_thread_created",
      execute: async (s) => {
        active = s.execution !== null
        history = (await s.getMessages()).messages
        entered.release()
        await release.opened
      },
    })
    const delivery = defineHook({
      id: "delivery",
      hook: "before_create_message",
      execute: async (_s, m) => {
        if (m.role === "user") {
          delivering.release()
          await commit.opened
        }
        return m
      },
    })
    const { layer } = treeSetup(
      {},
      {
        agents: [
          defineAgent({
            name: "asker",
            hooks: ["initialize", "delivery"],
            sideA: { prompt: "asker" },
            sideB: { human: true },
          }),
        ],
        hooks: [hook, delivery],
      },
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      const supervisor = yield* ThreadSupervisor
      try {
        yield* Effect.promise(() => entered.opened)
        expect(history).toStrictEqual([])
        expect(active).toBe(true)
        expect(yield* row(ref)).toMatchObject({
          holder_id: supervisor.holderId,
          run_state: "running",
          initialized_at: null,
        })
      } finally {
        release.release()
      }
      try {
        yield* Effect.promise(() => delivering.opened)
        expect(yield* row(ref)).toMatchObject({ initialized_at: expect.any(Number) })
        expect((yield* storedMessages(ref)).messages).toStrictEqual([])
      } finally {
        commit.release()
      }
      yield* settled(ref)
      const thread = yield* row(ref)
      const [first] = (yield* storedMessages(ref)).messages
      expect(thread?.initialized_at).toStrictEqual(expect.any(Number))
      expect(first?.created_at).toBeGreaterThanOrEqual(Number(thread?.initialized_at))
      expect(first).toMatchObject({ role: "user", metadata: { forwarded_from: id } })
    }).pipe(Effect.provide(layer))
  },
)

for (const wake of [true, false]) {
  it.effect(
    `decision 6 max_session_turns ${wake ? "reclaims a forwarded message" : "leaves an own-thread human message queued"}`,
    () => {
      const entered = gate()
      const release = gate()
      const secondTurn = gate()
      const setup = treeSetup(
        {
          byModel: {
            asker: {
              responses: [
                async () => {
                  entered.release()
                  await release.opened
                  return { text: "turn one" }
                },
                () => {
                  secondTurn.release()
                  return { text: "turn two" }
                },
              ],
            },
          },
        },
        {
          agents: [
            defineAgent({
              name: "asker",
              maxSessionTurns: 1,
              sideA: { prompt: "asker", stopOnResponse: true },
              sideB: { human: true },
            }),
          ],
        },
      )
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const ref = yield* createChild(id, "asker")
        const sql = yield* SqlClient
        try {
          yield* Effect.promise(() => entered.opened)
          if (wake) {
            expect(
              yield* invoke(id, "subagent_message", { agent: "asker", reference: ref, content: "again" }),
            ).toMatchObject({ status: "success" })
          } else {
            // Server rule 22: an admission from outside the thread's flow wakes it, even at a turn boundary. Only the
            // run's own flow leaves its message for the next trigger.
            const { flowId } = yield* RunStore.use((runs) => runs.senderState(ref, 0))
            const own = { kind: "flow", flowId: String(flowId) } as const
            const control = (yield* ThreadSupervisor).control(ref)
            yield* control.queueMessage({ role: "user", content: "again" }, newSecrets(), own)
          }
          expect(yield* sql`SELECT wake FROM queue WHERE thread_id=${ref}`).toEqual([{ wake: wake ? 1 : 0 }])
        } finally {
          release.release()
        }
        yield* settled(ref)
        if (wake) {
          yield* Effect.promise(() => secondTurn.opened)
        }
        yield* settled(ref)
        expect(yield* row(ref)).toMatchObject({ run_reason: "max_session_turns" })
        const messages = yield* sql`SELECT flow_id FROM messages WHERE thread_id=${ref} AND role='user' ORDER BY seq`
        expect(messages).toHaveLength(wake ? 2 : 1)
        if (wake) {
          expect(messages[1]?.flow_id).not.toBe(messages[0]?.flow_id)
        }
        expect(yield* sql`SELECT wake FROM queue WHERE thread_id=${ref}`).toEqual(wake ? [] : [{ wake: 0 }])
      }).pipe(Effect.provide(setup.layer))
    },
  )
}
for (const failure of ["initialization", "setup"]) {
  it.effect(
    `decision 7 ${failure} failure holds the untaken entry without starting again until a new admission`,
    () => {
      let attempts = 0
      const hook = defineHook({
        id: "break_once",
        hook: "after_thread_created",
        execute: async () => {
          attempts++
          if (failure === "initialization" && attempts === 1) {
            throw new Error("broken initialization")
          }
        },
      })
      const agent = defineAgent({
        name: "asker",
        hooks: ["break_once"],
        sideA: { prompt: "asker" },
        sideB: failure === "setup" ? { prompt: "removed_prompt" } : { human: true },
      })
      const base = treeSetup().setup
      const layer = makeLayer({
        ...base,
        agents: [agent, ...(base.agents ?? []).filter((a) => a.name !== "asker")],
        hooks: [hook],
      })
      return Effect.gen(function* () {
        const sql = yield* SqlClient
        yield* sql`CREATE TEMP TABLE starts(thread_id TEXT)`
        yield* sql`CREATE TEMP TRIGGER count_starts AFTER UPDATE OF flow_id ON threads WHEN NEW.flow_id IS NOT NULL AND OLD.flow_id IS NOT NEW.flow_id BEGIN INSERT INTO starts VALUES (NEW.id); END`
        const { id } = yield* createThread("assistant")
        const ref = yield* createChild(id, "asker")
        yield* settled(ref)
        expect(yield* row(ref)).toMatchObject({
          start_failed_at: expect.any(Number),
          run_state: "failed",
          run_reason: "fatal_error",
        })
        expect((yield* storedMessages(ref)).messages).toStrictEqual([])
        expect(yield* sql`SELECT wake,disposition FROM queue WHERE thread_id=${ref}`).toEqual([
          { wake: 1, disposition: "pending" },
        ])
        for (let n = 0; n < 10; n++) {
          yield* TestClock.adjust("250 millis")
        }
        expect(yield* sql`SELECT thread_id FROM starts WHERE thread_id=${ref}`).toHaveLength(1)
        if (failure === "setup") {
          yield* sql`UPDATE threads SET agent_id='notes' WHERE id=${ref}`
        }
        yield* settled(id)
        yield* invoke(id, "subagent_message", { agent: "asker", reference: ref, content: "retry" })
        yield* settled(ref)
        expect(yield* sql`SELECT thread_id FROM starts WHERE thread_id=${ref}`).toHaveLength(2)
        expect(yield* row(ref)).toMatchObject({ start_failed_at: null, run_state: "idle" })
        expect(
          (yield* storedMessages(ref)).messages.filter((m) => m.role === "user").map((m) => m.content),
        ).toStrictEqual(['{"topic":"tides"}', "retry"])
      }).pipe(Effect.provide(layer))
    },
  )
}

it.effect("decision 6 the first control poll claims obligations only in an opened tree", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const opened = yield* threads.createThread({ agentId: "assistant" })
    const other = yield* threads.createThread({ agentId: "assistant" })
    const child = yield* seedChild(opened.id)
    const unrelated = yield* seedChild(other.id)
    const sql = yield* SqlClient
    for (const ref of [child.id, unrelated.id]) {
      yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake) VALUES (${ref},'message','{"role":"user","content":"pending"}',0,1)`
    }
    const supervisor = yield* ThreadSupervisor
    supervisor.control(opened.id)
    yield* TestClock.adjust("250 millis")
    yield* supervisor.settled(child.id)
    expect((yield* storedMessages(child.id)).messages.map((m) => m.content)).toContain("pending")
    expect(yield* row(unrelated.id)).toMatchObject({ run_state: "idle", initialized_at: null })
    expect(yield* sql`SELECT thread_id FROM queue WHERE wake=1`).toEqual([{ thread_id: unrelated.id }])
  }).pipe(Effect.provide(treeSetup().layer)),
)

const pendingWake = (threadId: string) =>
  SqlClient.use(
    (sql) =>
      sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake) VALUES (${threadId},'message','{"role":"user","content":"pending"}',0,1)`,
  )
const contents = (threadId: string) => Effect.map(storedMessages(threadId), (r) => r.messages.map((m) => m.content))

it.effect("decision 6 every control poll claims an opened tree's obligation once its remote holder is gone", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const { id } = yield* threads.createThread({ agentId: "assistant" })
    const child = yield* seedChild(id)
    const sql = yield* SqlClient
    const holder = { id: "other-supervisor", pid: processId }
    yield* RunStore.use((s) => s.acquireHolder(holder))
    yield* sql`UPDATE threads SET initialized_at=1,run_state='running',holder_id=${holder.id},flow_id=${claim.flowId} WHERE id=${child.id}`
    yield* pendingWake(child.id)
    const supervisor = yield* ThreadSupervisor
    supervisor.control(id)
    const waiting = yield* Effect.forkScoped(supervisor.awaitQuiet(id))
    yield* TestClock.adjust("250 millis")
    expect(yield* row(child.id)).toMatchObject({ run_state: "running", holder_id: holder.id })
    // The remote holder dies after the opening scan. Its claim now names a holder this process never registered.
    yield* sql`INSERT INTO holders(id,pid) VALUES ('dead-supervisor',${processId})`
    yield* sql`UPDATE threads SET holder_id='dead-supervisor' WHERE id=${child.id}`
    yield* TestClock.adjust("250 millis")
    yield* supervisor.settled(child.id)
    expect(yield* contents(child.id)).toContain("pending")
    yield* TestClock.adjust("250 millis")
    expect(yield* Fiber.join(waiting)).toBe(0)
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 1: a stop holds only what it stopped, so the Ctrl-C here stops the root's running send.
it.effect(
  "decision 6 a human send after a Ctrl-C lets the next control poll claim the opened tree's obligation",
  () => {
    const entered = gate()
    const leave = gate()
    const held = async () => {
      entered.release()
      await leave.opened
      return { text: "stopped" }
    }
    return Effect.gen(function* () {
      const threads = yield* ThreadStore
      const { id } = yield* threads.createThread({ agentId: "assistant" })
      const child = yield* seedChild(id)
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child.id}`
      const supervisor = yield* ThreadSupervisor
      const running = yield* Effect.forkChild(supervisor.send(id, "running"))
      yield* Effect.promise(() => entered.opened)
      expect(yield* supervisor.stopAll).toBe(true)
      leave.release()
      yield* Fiber.join(running)
      yield* pendingWake(child.id)
      yield* TestClock.adjust("250 millis")
      expect(yield* row(child.id)).toMatchObject({ run_state: "idle" })
      expect(yield* supervisor.awaitQuiet(id)).toBe(1)
      yield* supervisor.send(id, "again")
      yield* TestClock.adjust("250 millis")
      yield* supervisor.settled(child.id)
      expect(yield* contents(child.id)).toContain("pending")
    }).pipe(Effect.provide(treeSetup({ byModel: { lead: { responses: [held, { text: "lead reply" }] } } }).layer))
  },
)

it.effect("decision 5 after the first Ctrl-C a tool in flight admits a wake entry that no claim starts", () => {
  const entered = gate()
  const release = gate()
  const relay = defineTool({
    description: "Queue to the child after the stop",
    execute: async (s: ThreadState) => {
      const [entry] = s.children
      expect.assert(entry, "expected a child to queue to")
      const child = await s.getChildThread(entry.reference)
      expect.assert(child, "expected a handle on the child")
      entered.release()
      await release.opened
      await child.queueMessage({ role: "user", content: "late" })
      return { status: "success", result: "queued" }
    },
  })
  const { layer } = treeSetup(
    { byModel: { lead: { responses: [{ toolCalls: [{ name: "relay", arguments: {} }] }, { text: "done" }] } } },
    { tools: { relay } },
  )
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const supervisor = yield* ThreadSupervisor
    const run = yield* Effect.forkScoped(supervisor.send(id, "go"))
    yield* Effect.promise(() => entered.opened)
    try {
      expect(yield* supervisor.stopAll).toBe(true)
    } finally {
      release.release()
    }
    yield* Fiber.join(run)
    yield* settled(ref)
    for (let n = 0; n < 4; n++) {
      yield* TestClock.adjust("250 millis")
    }
    expect(yield* contents(ref)).not.toContain("late")
    const sql = yield* SqlClient
    expect(yield* sql`SELECT wake,disposition FROM queue WHERE thread_id=${ref}`).toEqual([
      { wake: 1, disposition: "pending" },
    ])
    expect(yield* supervisor.awaitQuiet(id)).toBe(1)
  }).pipe(Effect.provide(layer))
})

it.effect("decision 5 after the first Ctrl-C a direct run's restart leaves an upward wake pending", () => {
  const entered = gate()
  const release = gate()
  const hold = defineTool({
    description: "Hold a direct call until the wake commits",
    execute: async () => {
      entered.release()
      await release.opened
      return { status: "success", result: "done" }
    },
  })
  const { layer } = treeSetup({}, { tools: { hold } })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const childState = yield* stateAtRest(ref)
    const supervisor = yield* ThreadSupervisor
    const sql = yield* SqlClient
    const direct = yield* Effect.forkChild(invoke(id, "hold"))
    yield* Effect.promise(() => entered.opened)
    try {
      expect(yield* supervisor.stopAll).toBe(true)
      const parent = yield* Effect.promise(() => childState.getParentThread())
      expect.assert(parent, "expected a handle on the parent")
      yield* Effect.promise(() => parent.queueMessage({ role: "user", content: "after stop" }))
      expect(yield* sql`SELECT wake,disposition FROM queue WHERE thread_id=${id}`).toEqual([
        { wake: 1, disposition: "pending" },
      ])
    } finally {
      release.release()
    }
    yield* Fiber.join(direct)
    yield* settled(id)
    for (let n = 0; n < 4; n++) {
      yield* TestClock.adjust("250 millis")
    }
    expect(yield* contents(id)).not.toContain("after stop")
    expect(yield* sql`SELECT disposition FROM queue WHERE thread_id=${id}`).toEqual([{ disposition: "pending" }])
    expect(yield* supervisor.awaitQuiet(id)).toBe(1)
  }).pipe(Effect.provide(layer))
})

it.effect(
  "decision 5 a start claim waiting for the connection when the first Ctrl-C arrives leaves its entry pending",
  () => {
    const entered = gate()
    const finish = gate()
    const { layer } = treeSetup({
      byModel: {
        lead: {
          responses: [
            async () => {
              entered.release()
              await finish.opened
              return { text: "done" }
            },
          ],
        },
      },
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const supervisor = yield* ThreadSupervisor
      const sql = yield* SqlClient
      const lead = yield* Effect.forkChild(supervisor.send(id, "go"))
      yield* Effect.promise(() => entered.opened)
      const child = yield* seedChild(id)
      yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake) VALUES (${child.id},'message','{"role":"user","content":"wake"}',0,1)`
      const locked = gate()
      const unlock = gate()
      const lock = yield* Effect.forkChild(
        sql.withTransaction(
          Effect.promise(async () => {
            locked.release()
            await unlock.opened
          }),
        ),
      )
      yield* Effect.promise(() => locked.opened)
      const wake = yield* Effect.forkChild(supervisor.control(child.id).wake, { startImmediately: true })
      // Server rule 23: the stop writes the tree's hold, so it too waits for the connection behind the claim.
      const stop = yield* Effect.forkChild(supervisor.stopAll, { startImmediately: true })
      try {
        expect(wake.pollUnsafe(), "the claim waits for the connection").toBeUndefined()
        expect(stop.pollUnsafe(), "the stop's hold waits for the connection").toBeUndefined()
      } finally {
        unlock.release()
      }
      try {
        expect(yield* Fiber.join(stop)).toBe(true)
      } finally {
        finish.release()
      }
      yield* Fiber.join(lock)
      yield* Fiber.join(wake)
      expect((yield* row(id))?.work_held).toBe(1)
      yield* Fiber.join(lead)
      yield* settled(child.id)
      expect(yield* contents(child.id)).not.toContain("wake")
      expect(yield* sql`SELECT disposition FROM queue WHERE thread_id=${child.id}`).toEqual([
        { disposition: "pending" },
      ])
    }).pipe(Effect.provide(layer))
  },
)

it.effect("decision 5 a terminated thread inside the subtree still connects its descendants to the quiet test", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const { id } = yield* threads.createThread({ agentId: "assistant" })
    const middle = yield* seedChild(id)
    const leaf = yield* seedChild(middle.id)
    const sql = yield* SqlClient
    yield* sql`UPDATE threads SET initialized_at=1 WHERE id IN (${middle.id},${leaf.id})`
    yield* sql`UPDATE threads SET terminated_at=1 WHERE id=${middle.id}`
    yield* pendingWake(leaf.id)
    const runs = yield* RunStore
    expect(yield* runs.subtreeBusy(id)).toStrictEqual({ running: 0, waiting: 1, held: false })
    expect(yield* runs.treeObligations(id)).toStrictEqual([leaf.id])
    yield* sql`DELETE FROM queue`
    yield* sql`UPDATE threads SET run_state='running' WHERE id IN (${middle.id},${leaf.id})`
    expect(yield* runs.subtreeBusy(id)).toStrictEqual({ running: 1, waiting: 0, held: false })
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("decision 5 waits for a local sibling but leaves a remote sibling to its owner", () => {
  const held = heldSend()
  const { layer } = treeSetup({ byModel: { watcher: { responses: [held.reply] } } })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const addressed = yield* seedChild(id)
    const remote = yield* seedChild(id, "notes")
    const sql = yield* SqlClient
    const supervisor = yield* ThreadSupervisor
    const holder = { id: "other-supervisor", pid: processId }
    yield* RunStore.use((runs) => runs.acquireHolder(holder))
    yield* sql`UPDATE threads SET initialized_at=1 WHERE parent_id=${id}`
    yield* sql`UPDATE threads SET run_state='running',holder_id=${holder.id},flow_id=${claim.flowId} WHERE id=${remote.id}`
    const waiting = yield* held.during(
      id,
      new Set(),
      Effect.gen(function* () {
        const wait = yield* Effect.forkScoped(supervisor.awaitQuiet(addressed.id))
        yield* TestClock.adjust("250 millis")
        expect(wait.pollUnsafe()).toBeUndefined()
        return wait
      }),
    )
    yield* TestClock.adjust("250 millis")
    expect(waiting.pollUnsafe()).toBeDefined()
    expect(yield* Fiber.join(waiting)).toBe(0)
    expect(yield* row(remote.id)).toMatchObject({ run_state: "running", holder_id: holder.id })
  }).pipe(Effect.provide(layer))
})

it.effect(
  "decision 5 awaitQuiet holds across a pending wake and a remotely held run and releases after both clear",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      const { id } = yield* threads.createThread({ agentId: "assistant" })
      const child = yield* seedChild(id)
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child.id}`
      yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake) VALUES (${child.id},'message','{"role":"user","content":"pending"}',0,1)`
      const supervisor = yield* ThreadSupervisor
      const holder = { id: "other-supervisor", pid: processId }
      yield* RunStore.use((s) => s.acquireHolder(holder))
      const waiting = yield* Effect.forkScoped(supervisor.awaitQuiet(id))
      yield* TestClock.adjust("250 millis")
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM queue WHERE thread_id=${child.id}`
          yield* sql`UPDATE threads SET run_state='running',holder_id=${holder.id},flow_id=${claim.flowId} WHERE id=${child.id}`
        }),
      )
      yield* TestClock.adjust("250 millis")
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* sql`UPDATE threads SET run_state='idle',holder_id=NULL,flow_id=NULL WHERE id=${child.id}`
      yield* TestClock.adjust("250 millis")
      yield* Fiber.join(waiting)
    }).pipe(Effect.provide(treeSetup().layer)),
)

it.live(
  "decision 6 a fresh process recovers after SIGKILL between the child claim and first take and takes the first entry exactly once",
  () =>
    Effect.gen(function* () {
      const { gate, db } = yield* setupWithPrefix("spindle-m3b-wake-")
      const dir = fixture("subagents")
      const options = ["--db", db, "--dir", dir, "--script", `${dir}/scripts/09-takeover.json`]
      const parent = yield* spindle(gate, ["run", "lead", "-m", "start", ...options])
      expect(yield* parent.exit, parent.err.join("\n")).toBe(0)
      const id = yield* threadIn(parent)
      const writer = yield* spawn(gate, storeProbe, ["create-hold", "--db", db, "--thread", id, "--cut", "after-claim"])
      const done = yield* Effect.forkScoped(writer.exit)
      yield* until(
        "probe held or exited",
        Effect.sync(() => writer.out.includes("held after-claim") || done.pollUnsafe() !== undefined),
      )
      expect(writer.out, writer.err.join("\n")).toContain("held after-claim")
      yield* writer.signal("SIGKILL")
      yield* Fiber.join(done)
      const before = yield* query(db, "SELECT id, initialized_at,run_state FROM threads WHERE parent_id=?", [id])
      expect(before).toMatchObject([{ initialized_at: null, run_state: "running" }])
      const ref = before[0]?.id
      expect.assert(typeof ref === "string")
      const pending = yield* query(
        db,
        "SELECT seq,json_extract(payload,'$.content') AS content FROM queue WHERE thread_id=? AND wake=1 AND disposition='pending'",
        [ref],
      )
      expect(pending).toHaveLength(1)
      // A hook may have completed before the killed process committed initialized_at.
      // Clear its witness so the next read proves the recovering process ran initialization.
      yield* query(db, "DELETE FROM kv WHERE thread_id=? AND key='first_history'", [ref])
      const resume = yield* spindle(gate, ["send", id, "-m", "tick", ...options])
      expect(yield* resume.exit, resume.err.join("\n")).toBe(0)
      expect(yield* query(db, "SELECT initialized_at FROM threads WHERE id=?", [ref])).toMatchObject([
        { initialized_at: expect.any(Number) },
      ])
      expect(yield* query(db, "SELECT value FROM kv WHERE thread_id=? AND key='first_history'", [ref])).toEqual([
        { value: "[]" },
      ])
      expect(
        yield* query(
          db,
          "SELECT admission_seq AS seq,content FROM messages WHERE thread_id=? AND role='user' AND admission_seq IS NOT NULL",
          [ref],
        ),
      ).toStrictEqual(pending)
      expect(yield* query(db, "SELECT seq FROM queue WHERE thread_id=?", [ref])).toStrictEqual([])
    }).pipe(Effect.timeout("30 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  35_000,
)

// Server rule 23: the settings are the root's stored ones, so each send names its own retries.
it.effect("decision 6 a human send refreshes the settings a takeover in its opened tree starts runs with", () => {
  const seen: (readonly [string, unknown])[] = []
  const marker = rejecting("pending")
  return Effect.gen(function* () {
    const threads = yield* ThreadStore
    const { id } = yield* threads.createThread({ agentId: "assistant" })
    const child = yield* seedChild(id)
    const sql = yield* SqlClient
    yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child.id}`
    const supervisor = yield* ThreadSupervisor
    supervisor.control(id)
    yield* supervisor.stopAll
    yield* pendingWake(child.id)
    yield* supervisor.send(id, "again", { retries: 3 })
    yield* TestClock.adjust("250 millis")
    yield* supervisor.settled(child.id)
    // Fix round 1, item 12: the takeover's run retried as the send's settings allow.
    expect({ claims: claimsOf(seen, child.id), requests: marker.requests() }).toStrictEqual({
      claims: [[child.id, 3]],
      requests: 4,
    })
  }).pipe(Effect.provide(selecting(treeSetup({ byModel: { asker: marker } }).setup, seen)))
})

it.effect(
  "decision 7 a human send's run that fails initialization again suspends the start until a new admission",
  () => {
    let attempts = 0
    const hook = defineHook({
      id: "always_break",
      hook: "after_thread_created",
      execute: async () => {
        attempts++
        throw new Error("broken initialization")
      },
    })
    const base = treeSetup().setup
    const layer = makeLayer({
      ...base,
      agents: [
        defineAgent({ name: "asker", hooks: ["always_break"], sideA: { prompt: "asker" }, sideB: { human: true } }),
        ...(base.agents ?? []).filter((a) => a.name !== "asker"),
      ],
      hooks: [hook],
    })
    return Effect.gen(function* () {
      const supervisor = yield* ThreadSupervisor
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      expect(attempts).toBe(1)
      yield* Effect.exit(supervisor.send(ref, "hello"))
      yield* settled(ref)
      expect(attempts).toBe(2)
      expect(yield* row(ref)).toMatchObject({ start_failed_at: expect.any(Number), run_state: "failed" })
      for (let n = 0; n < 10; n++) {
        yield* TestClock.adjust("250 millis")
      }
      yield* settled(ref)
      expect(attempts).toBe(2)
    }).pipe(Effect.provide(layer))
  },
)

it.effect(
  "decision 7 a retried initialization redacts a stored text value that the child's prompt declares secret",
  () => {
    const secret = "declared-secret-7007"
    let attempts = 0
    const hook = defineHook({
      id: "leak_on_retry",
      hook: "after_thread_created",
      execute: async (state) => {
        attempts++
        if (attempts === 1) {
          throw new Error("broken initialization")
        }
        await state.injectMessage({ role: "user", content: `token ${await state.env("TOKEN")}` })
      },
    })
    const base = treeSetup().setup
    const layer = makeLayer({
      ...base,
      agents: [
        defineAgent({ name: "asker", hooks: ["leak_on_retry"], sideA: { prompt: "asker" }, sideB: { human: true } }),
        ...(base.agents ?? []).filter((a) => a.name !== "asker"),
      ],
      prompts: (base.prompts ?? []).map((prompt) =>
        prompt.name === "asker"
          ? definePrompt({
              ...prompt,
              variables: [{ name: "TOKEN", type: "secret", required: false, description: "A token" }],
            })
          : prompt,
      ),
      hooks: [hook],
    })
    return Effect.gen(function* () {
      const sql = yield* SqlClient
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const sealed = yield* sealedFor(sql, ref, "TOKEN", secret)
      yield* sql`INSERT INTO thread_env (thread_id, name, sealed, type) VALUES (${ref}, 'TOKEN', ${sealed}, 'text')`
      yield* settled(id)
      yield* invoke(id, "subagent_message", { agent: "asker", reference: ref, content: "retry" })
      yield* settled(ref)
      expect(attempts).toBe(2)
      const contents = (yield* storedMessages(ref)).messages.map((message) => message.content)
      expect(contents).toContain("token [redacted]")
      expect(contents.filter((content) => content?.includes(secret))).toStrictEqual([])
    }).pipe(Effect.provide(layer))
  },
)
