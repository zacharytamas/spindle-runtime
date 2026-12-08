import { expect, it } from "@effect/vitest"
import { defineHandler } from "@standardagents/spec"
import { Effect, Fiber, FileSystem, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { gate } from "#conformance/scenarios/harness.ts"
import { PlatformLive, processId, SqliteLive } from "#platform"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { conformanceModules, fixture } from "#runtime/test/cli/chat-process.ts"
import { exists, query, setupWithPrefix, spindle, threadIn, touch, until } from "#runtime/test/cli/processes.ts"
import { createCall, row, seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, fnTool, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { inMemory, storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const tree = Effect.gen(function* tree() {
  const { id: root } = yield* ThreadStore.use((s) => s.createThread({ agentId: "lead" }))
  const branch = (yield* seedChild(root)).id
  const grand = (yield* seedChild(branch)).id
  const sibling = (yield* seedChild(root)).id
  return { root, branch, grand, sibling }
})

it.effect("terminate commits a subtree at one timestamp, settles its runs and updates fresh parent registries", () =>
  withDatabaseFile((file) =>
    Effect.gen(function* () {
      const { root, branch, grand, sibling } = yield* tree
      const runs = yield* RunStore
      for (const child of [branch, grand, sibling]) {
        yield* runs.claimDirect(child, { holder: "seed", flowId: child }, external)
      }
      const at = yield* runs.terminate(branch, external)
      const facts = yield* query(file, "SELECT id,terminated_at,run_state,run_reason FROM threads ORDER BY rowid")
      expect(facts).toEqual([
        { id: root, terminated_at: null, run_state: "idle", run_reason: null },
        { id: branch, terminated_at: at, run_state: "idle", run_reason: "aborted" },
        { id: grand, terminated_at: at, run_state: "idle", run_reason: "aborted" },
        { id: sibling, terminated_at: null, run_state: "running", run_reason: null },
      ])
      expect((yield* stateAtRest(root)).children.map((c) => c.status)).toStrictEqual(["terminated", "running"])
      expect((yield* stateAtRest(branch)).children.map((c) => c.status)).toStrictEqual(["terminated"])
    }).pipe(Effect.provide(upwardSetup([], { layer: { filename: file } }).layer))
  )
)

it.effect("a descendant write failure rolls back the entire terminate cascade", () =>
  Effect.gen(function* () {
    const { branch, grand } = yield* tree
    const sql = yield* SqlClient
    const runs = yield* RunStore
    // Fail the operation inside the last descendant write, after at least one other row could have changed.
    yield* sql`CREATE TEMP TABLE prevent_terminate(id TEXT PRIMARY KEY)`
    yield* sql`INSERT INTO prevent_terminate VALUES (${grand})`
    yield* sql`CREATE TEMP TRIGGER refuse_leaf BEFORE UPDATE OF terminated_at ON threads
      WHEN NEW.id IN (SELECT id FROM prevent_terminate) BEGIN SELECT RAISE(ABORT,'injected leaf failure'); END`
    expect((yield* Effect.result(runs.terminate(branch, external)))._tag).toBe("Failure")
    expect(yield* sql`SELECT id FROM threads WHERE terminated_at IS NOT NULL`).toStrictEqual([])
  }).pipe(Effect.provide(inMemory))
)

it.effect(
  "repeat terminate checks authority and reaches a live grandchild behind historical terminated ancestors",
  () =>
    Effect.gen(function* () {
      const { branch, grand, root, sibling } = yield* tree
      const sql = yield* SqlClient
      const runs = yield* RunStore
      yield* sql`UPDATE threads SET terminated_at=7 WHERE id=${root}`
      yield* sql`UPDATE threads SET terminated_at=8 WHERE id=${branch}`
      const refused = yield* Effect.result(
        runs.terminate(root, { kind: "handle", flowId: null, terminated: 7, expired: () => true })
      )
      expect(refused._tag).toBe("Failure")
      expect((yield* row(grand))?.terminated_at).toBeNull()
      expect(yield* runs.terminate(root, external)).toBe(7)
      const times = yield* sql`SELECT id,terminated_at FROM threads WHERE id IN (${grand},${sibling})`
      expect(times).toMatchObject([1, 2].map(() => ({ terminated_at: expect.any(Number) })))
      expect(times[0]?.terminated_at).toBe(times[1]?.terminated_at)
      expect((yield* row(branch))?.terminated_at).toBe(8)
    }).pipe(Effect.provide(inMemory))
)

it.effect("a repeat terminate from a retired flow refuses and changes no live descendant", () =>
  Effect.gen(function* () {
    const { branch, grand, root } = yield* tree
    const sql = yield* SqlClient
    const runs = yield* RunStore
    const holder = crypto.randomUUID()
    yield* runs.acquireHolder({ id: holder, pid: processId })
    const retired = { holder, flowId: "retired-flow" }
    yield* runs.claimDirect(root, retired, external)
    // Historical state (review R9): the root was terminated and its run settled, while its subtree stayed live.
    yield* sql`UPDATE threads SET terminated_at=7, flow_id=NULL, holder_id=NULL, run_state='idle' WHERE id=${root}`
    const refused = yield* Effect.result(runs.terminate(root, { kind: "flow", flowId: retired.flowId }))
    expect(refused._tag === "Failure" && refused.failure._tag).toBe("FlowEnded")
    expect((yield* row(branch))?.terminated_at).toBeNull()
    expect((yield* row(grand))?.terminated_at).toBeNull()
  }).pipe(Effect.provide(inMemory))
)

// The child tool keeps its run in user code until the test releases it or its own abort signal fires.
const heldChild = () => {
  const release = gate()
  const entered = gate()
  const aborted: string[] = []
  const tool = fnTool(async (s) => {
    const signal = s.execution?.abortSignal
    const onAbort = () => {
      aborted.push(s.threadId)
      release.release()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      entered.release()
      await release.opened
      await s.stopSession({ result: "served" }).catch(() => undefined)
    } finally {
      signal?.removeEventListener("abort", onAbort)
    }
  })
  return { tool, release, entered, aborted }
}
const waitingParent = (hold: ReturnType<typeof heldChild>, count = 1) => {
  const { layer } = upwardSetup([calls("held"), calls("held"), calls("held")], {
    tools: { held: hold.tool },
    handlers: {
      delegate: defineHandler({
        execute: async (s) => {
          await Promise.all(
            Array.from({ length: count }, (_, i) =>
              s.invokeTool("subagent_create", createCall("asker", String(i)).arguments)
            )
          )
        },
      }),
    },
    setup: {
      agent: {
        sideA: {
          handler: "delegate",
          subagents: [{ agent: "asker", blocking: true, maxInstances: 1, parentCommunication: "explicit" }],
        },
        sideB: { human: true },
      },
    },
  })
  return layer
}
const startParent = Effect.gen(function* startParent() {
  const { id } = yield* createThread("assistant")
  const run = yield* Effect.forkScoped(sendMessage(id, "go"))
  return { id, run }
})
type Parent = Effect.Success<typeof startParent>
const children = (id: string) =>
  SqlClient.use((sql) => sql<{ id: string }>`SELECT id FROM threads WHERE parent_id=${id}`)
const childWaits = (child: string) =>
  SqlClient.use(
    (sql) => sql<{ wait_id: string; session_id: string | null; outcome: string | null; result: string | null }>`
  SELECT wait_id,session_id,outcome,result FROM subagent_waits WHERE child=${child} ORDER BY entry_seq`
  )
const waitUntil = <E, R>(parent: Parent, check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* waitUntil() {
    while (!(yield* check) && !parent.run.pollUnsafe()) {
      yield* Effect.yieldNow
    }
  })
const enteredChild = (parent: Parent, hold: ReturnType<typeof heldChild>) =>
  Effect.gen(function* enteredChild() {
    yield* Effect.raceFirst(
      Effect.promise(() => hold.entered.opened),
      Fiber.join(parent.run)
    )
    const [child] = yield* children(parent.id)
    expect.assert(child, "The handler returned before its child entered the held tool")
    return child.id
  })
const abortParent = (p: Parent) =>
  Effect.gen(function* abortParent() {
    const supervisor = yield* ThreadSupervisor
    const settled = yield* supervisor.abort(p.id)
    expect.assert(settled, "Parent settled before abort reached it")
    yield* settled.await
    yield* Fiber.join(p.run)
  })

it.effect("parent abort unwinds two same-flow handler waits and cancels the exclusively served local session", () => {
  const held = heldChild()
  return Effect.gen(function* () {
    const parent = yield* startParent
    const child = yield* enteredChild(parent, held)
    yield* waitUntil(
      parent,
      Effect.map(childWaits(child), (w) => w.length === 2)
    )
    const wait = yield* childWaits(child)
    expect(wait).toHaveLength(2)
    const session = (yield* row(child))?.session_id
    expect(wait.some((w) => w.session_id === session)).toBe(true)
    yield* abortParent(parent)
    yield* ThreadSupervisor.use((s) => s.settled(child))
    expect(held.aborted).toStrictEqual([child])
    expect((yield* row(child))?.run_reason).toMatch(/^aborted/)
    expect(yield* childWaits(child)).toStrictEqual([])
  }).pipe(Effect.ensuring(Effect.sync(held.release.release)), Effect.provide(waitingParent(held, 2)))
})

it.effect("a parent abort whose settlement rolls back cancels no served child", () => {
  const held = heldChild()
  return Effect.gen(function* () {
    const parent = yield* startParent
    const child = yield* enteredChild(parent, held)
    yield* waitUntil(
      parent,
      Effect.map(childWaits(child), (w) => w.length === 2)
    )
    const sql = yield* SqlClient
    yield* sql`CREATE TEMP TABLE fail_parent(id TEXT)`
    yield* sql`INSERT INTO fail_parent VALUES (${parent.id})`
    yield* sql`CREATE TEMP TRIGGER rollback_parent BEFORE UPDATE OF run_state ON threads
      WHEN OLD.id IN (SELECT id FROM fail_parent) AND NEW.run_state = 'idle'
      BEGIN SELECT RAISE(ABORT, 'injected settlement write failure'); END`
    const ending = yield* ThreadSupervisor.use((s) => s.abort(parent.id))
    expect.assert(ending, "Parent settled before abort reached it")
    yield* Effect.exit(ending.await)
    for (let n = 0; n < 20; n++) {
      yield* Effect.yieldNow
    }
    expect((yield* row(parent.id))?.run_state).toBe("running")
    expect(yield* childWaits(child)).toHaveLength(2)
    expect(held.aborted).toStrictEqual([])
    expect((yield* row(child))?.run_state).toBe("running")
    yield* sql`DROP TRIGGER rollback_parent`
  }).pipe(Effect.ensuring(Effect.sync(held.release.release)), Effect.provide(waitingParent(held, 2)))
})

it.effect("seeded other owner bound to the same session survives parent abort and receives the child result", () => {
  const held = heldChild()
  return Effect.gen(function* () {
    const owner = yield* startParent
    const child = yield* enteredChild(owner, held)
    const other = yield* startParent
    yield* waitUntil(
      other,
      Effect.map(children(other.id), (refs) => refs.length === 1)
    )
    const [otherChild] = yield* children(other.id)
    expect.assert(otherChild)
    yield* waitUntil(
      other,
      Effect.map(childWaits(otherChild.id), (rows) => rows.some((w) => w.session_id !== null))
    )
    const [bound] = yield* childWaits(child)
    const [survivor] = yield* childWaits(otherChild.id)
    expect.assert(bound?.session_id && survivor)
    const sql = yield* SqlClient
    // Separate live flows naturally own separate children. Seed just the foreign row's target for this store guard.
    yield* sql`UPDATE subagent_waits SET child=${child},session_id=${bound.session_id} WHERE wait_id=${survivor.wait_id}`
    yield* abortParent(owner)
    expect((yield* row(child))?.run_state).toBe("running")
    expect(held.aborted).toStrictEqual([])
    expect(yield* childWaits(child)).toMatchObject([{ wait_id: survivor.wait_id, outcome: null }])
    // Observe the survivor's answer at commit while the other parent's observer still cannot acknowledge it.
    const runs = yield* RunStore
    const flow = (yield* row(child))?.flow_id
    expect.assert(typeof flow === "string")
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* runs.settle(
          child,
          { flowId: flow },
          { state: "idle", reason: "session_stop" },
          {
            continueIfQueued: false,
            closing: "",
            upward: { result: "still served", secrets: { values: new Set(), names: new Set() } },
          }
        )
        expect(yield* childWaits(child)).toMatchObject([
          { wait_id: survivor.wait_id, outcome: "success", result: "still served" },
        ])
      })
    )
    held.release.release()
    yield* TestClock.adjust("250 millis")
  }).pipe(Effect.ensuring(Effect.sync(held.release.release)), Effect.provide(waitingParent(held)))
})

it.effect("abort of a queued continuation leaves the child's unrelated earlier local run alive", () => {
  const held = heldChild()
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const { id: child } = yield* seedChild(id)
    const sql = yield* SqlClient
    yield* sql`UPDATE subagents SET blocking=1,parent_communication='explicit' WHERE reference=${child}`
    const earlier = yield* Effect.forkScoped(sendMessage(child, "earlier work"))
    yield* Effect.promise(() => held.entered.opened)
    const oldFlow = (yield* row(child))?.flow_id
    const parent = { id, run: yield* Effect.forkScoped(sendMessage(id, "continue")) }
    yield* waitUntil(
      parent,
      Effect.map(sql`SELECT seq FROM queue WHERE thread_id=${child} AND wake=1`, (q) => q.length > 0)
    )
    expect(parent.run.pollUnsafe(), "The handler must still be waiting for its queued continuation").toBeUndefined()
    expect(yield* childWaits(child)).toMatchObject([{ session_id: null }])
    yield* abortParent(parent)
    expect(yield* childWaits(child)).toStrictEqual([])
    expect(yield* row(child)).toMatchObject({ flow_id: oldFlow, run_state: "running" })
    expect(held.aborted).toStrictEqual([])
    held.release.release()
    yield* Fiber.join(earlier)
  }).pipe(Effect.ensuring(Effect.sync(held.release.release)), Effect.provide(waitingParent(held)))
})

const crashTree = Effect.gen(function* crashTree() {
  const s = yield* setupWithPrefix("spindle-wait-recovery-")
  const fs = yield* FileSystem.FileSystem
  const project = s.at("subagents")
  yield* fs.copy(fixture("subagents"), project)
  yield* fs.symlink(conformanceModules, s.at("node_modules"))
  yield* fs.symlink(fixture("queue"), s.at("queue"))
  yield* fs.writeFileString(
    `${project}/agents/agents/crash_parent.ts`,
    `export default {name:"crash_parent",sideA:{prompt:"lead",
    subagents:[{agent:"approver",blocking:true}]},sideB:{human:true},hooks:["hold_result"]}`
  )
  // A process-wide kill here lands after the close's commit and before the result insert. The second wire
  // call is already in the same caller message and has never been dispatched.
  yield* fs.writeFileString(
    `${project}/agents/hooks/hold_result.ts`,
    `export default {id:"hold_result",hook:"before_store_tool_result",
    execute:async(s,call,result)=>{if(call.function.name==="subagent_create") await s.invokeTool("hold",{name:"result",watch:true});return result}}`
  )
  const script = (name: string, byModel: Record<string, readonly unknown[]>) =>
    fs.writeFileString(
      s.at(name),
      JSON.stringify({
        responses: [{ text: "resumed" }],
        repeat: true,
        byModel: Object.fromEntries(Object.entries(byModel).map(([key, responses]) => [key, { responses }])),
      })
    )
  const flags = (name: string) => ["--db", s.db, "--dir", project, "--script", s.at(name)]
  const call = (id: string) => ({ ...createCall("approver", id), id })
  const start = (answered: boolean) =>
    Effect.gen(function* start() {
      yield* script("start.json", {
        lead: [{ toolCalls: [call("first"), call("sibling")] }, { text: "resumed" }],
        approver: answered ? [calls("finish", { result: "original child payload" })] : [{ text: "Approve?" }],
      })
      const parent = yield* spindle(s.gate, ["run", "crash_parent", "-m", "go", ...flags("start.json")])
      const root = yield* threadIn(parent)
      const exit = yield* Effect.forkScoped(parent.exit)
      yield* until(
        "the chosen cut or an early tool result",
        Effect.gen(function* start() {
          if ((yield* exists(s.at("tool-entered-result"))) || exit.pollUnsafe()) {
            return true
          }
          return (
            !answered &&
            (yield* query(s.db, "SELECT id FROM threads WHERE parent_id=? AND session_due='b'", [root])).length === 1
          )
        })
      )
      return { parent, root }
    })
  return { ...s, flags, script, start }
})
const readBatch = (db: string, root: string) =>
  query(
    db,
    `SELECT tool_call_id,tool_status,content FROM messages
  WHERE thread_id=? AND role='tool' AND tool_call_id IN ('first','sibling') ORDER BY seq`,
    [root]
  )

// The recovery process uses its own connection. Deferred constraints make any partial commit fail, regardless of
// whether it inserts a result, deletes the wait, or releases the parent flow first.
const observeRepair = (db: string, root: string, child: unknown) =>
  SqlClient.use((sql) =>
    sql.withTransaction(
      Effect.gen(function* observeRepair() {
        yield* sql`CREATE TABLE repair_target(parent TEXT, child TEXT)`
        yield* sql`INSERT INTO repair_target VALUES (${root},${child})`
        yield* sql`CREATE TABLE repair_phase(n INTEGER PRIMARY KEY)`
        yield* sql`INSERT INTO repair_phase VALUES (0)`
        yield* sql`CREATE TABLE repair_part(part TEXT PRIMARY KEY, n INTEGER REFERENCES repair_phase(n) DEFERRABLE INITIALLY DEFERRED)`
        yield* sql`INSERT INTO repair_part VALUES ('first',0),('sibling',0),('wait',0)`
        yield* sql`CREATE TRIGGER released_parent AFTER UPDATE OF run_state ON threads WHEN OLD.run_state='running'
    AND NEW.run_reason='execution_lost' AND NEW.id IN (SELECT parent FROM repair_target)
    BEGIN UPDATE repair_phase SET n=1; END`
        yield* sql`CREATE TRIGGER repaired_call AFTER INSERT ON messages WHEN NEW.role='tool' AND NEW.thread_id IN (SELECT parent FROM repair_target)
    BEGIN UPDATE repair_part SET n=1 WHERE part=NEW.tool_call_id; END`
        yield* sql`CREATE TRIGGER deleted_wait AFTER DELETE ON subagent_waits WHEN OLD.child IN (SELECT child FROM repair_target)
    BEGIN UPDATE repair_part SET n=1 WHERE part='wait'; END`
      })
    )
  ).pipe(Effect.provide(SqliteLive({ filename: db })))

for (const cut of ["waiting", "answered"] as const) {
  it.live(
    `SIGKILL at the ${cut} cut repairs each wire call once and releases only the lost flow's waits`,
    () =>
      Effect.gen(function* () {
        const s = yield* crashTree
        const { parent, root } = yield* s.start(cut === "answered")
        yield* parent.signal("SIGKILL")
        yield* parent.exit
        expect(yield* readBatch(s.db, root)).toStrictEqual([])
        const children = yield* query(s.db, "SELECT id FROM threads WHERE parent_id=?", [root])
        const child = children[0]?.id
        const snapshot = child
          ? yield* query(s.db, "SELECT session_id,outcome,result FROM subagent_waits WHERE child=?", [child])
          : []
        if (child) {
          yield* observeRepair(s.db, root, child)
        }
        yield* s.script("resume.json", {
          lead: [{ text: "resumed" }],
          approver: [calls("finish", { result: "later close" })],
        })
        const reopen = () => spindle(s.gate, ["send", root, "-m", "recover", ...s.flags("resume.json")])
        const expected = [
          {
            tool_call_id: "first",
            tool_status: cut === "answered" ? "success" : "error",
            content: cut === "answered" ? "original child payload" : CLOSING.lost,
          },
          { tool_call_id: "sibling", tool_status: "error", content: CLOSING.lost },
        ]
        for (let i = 0; i < 2; i++) {
          const resume = yield* reopen()
          expect(yield* resume.exit, resume.err.join("\n")).toBe(0)
          expect(yield* readBatch(s.db, root)).toEqual(expected)
          expect(snapshot).toMatchObject([
            {
              session_id: expect.any(String),
              outcome: cut === "waiting" ? null : "success",
              result: cut === "waiting" ? null : "original child payload",
            },
          ])
          expect(yield* query(s.db, "SELECT wait_id FROM subagent_waits")).toStrictEqual([])
        }
        expect(children).toHaveLength(1)
        if (cut === "waiting") {
          const late = yield* spindle(s.gate, [
            "send",
            String(children[0]?.id),
            "-m",
            "answer",
            ...s.flags("resume.json"),
          ])
          expect(yield* late.exit, late.err.join("\n")).toBe(0)
        }
        expect(
          yield* query(s.db, "SELECT content FROM messages WHERE thread_id=? AND subagent_id=?", [
            root,
            children[0]?.id,
          ])
        ).toMatchObject([
          { content: expect.stringContaining(cut === "waiting" ? "later close" : "original child payload") },
        ])
        expect(yield* readBatch(s.db, root)).toEqual(expected)
      }).pipe(Effect.timeout("45 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    50_000
  )
}

for (const answered of [true, false]) {
  it.live(
    `cascade terminate repairs the parent's ${answered ? "answered" : "unanswered"} call in the termination transaction`,
    () =>
      Effect.gen(function* () {
        const s = yield* crashTree
        const { root, parent } = yield* s.start(answered)
        try {
          const stamp = yield* RunStore.use((r) => r.terminate(root, external)).pipe(Effect.provide(storeAt(s.db)))
          const [first] = yield* readBatch(s.db, root)
          if (answered) {
            expect(first).toEqual({
              tool_call_id: "first",
              tool_status: "success",
              content: "original child payload",
            })
          } else {
            expect(first).toMatchObject({
              tool_call_id: "first",
              tool_status: "error",
              content: expect.stringMatching(/child.*terminated/i),
            })
            expect(first?.content).not.toContain("subagent_message")
          }
          expect(yield* query(s.db, "SELECT terminated_at FROM threads WHERE parent_id=?", [root])).toEqual([
            { terminated_at: stamp },
          ])
          expect(yield* query(s.db, "SELECT wait_id FROM subagent_waits")).toStrictEqual([])
        } finally {
          yield* touch(s.at("release-result"))
        }
        yield* parent.exit
      }).pipe(Effect.timeout("38 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    45_000
  )
}

it.live(
  "a parent's abort leaves a bound child running in a second process and removes the local wait",
  () =>
    Effect.gen(function* () {
      const s = yield* crashTree
      const { root, parent } = yield* s.start(false)
      const [child] = yield* query(s.db, "SELECT id FROM threads WHERE parent_id=? AND session_due='b'", [root])
      expect.assert(child, "The parent returned before its child parked")
      yield* s.script("remote.json", {
        approver: [calls("hold", { name: "remote", watch: true }), calls("finish", { result: "remote completion" })],
      })
      const remote = yield* spindle(s.gate, ["send", String(child.id), "-m", "approve", ...s.flags("remote.json")])
      try {
        yield* until("second process to serve the bound session", exists(s.at("tool-entered-remote")))
        const [serving] = yield* query(s.db, "SELECT flow_id,session_id,session_flow FROM threads WHERE id=?", [
          child.id,
        ])
        expect(serving?.flow_id).toBe(serving?.session_flow)
        yield* parent.signal("SIGINT")
        yield* until(
          "graceful stop acknowledgement",
          Effect.sync(() => parent.err.some((l) => l.includes("stopping thread")))
        )
        yield* touch(s.at("release-result"))
        yield* parent.signal("SIGINT")
        yield* until(
          "parent abort to commit",
          Effect.map(query(s.db, "SELECT run_state FROM threads WHERE id=?", [root]), (r) => r[0]?.run_state === "idle")
        )
        expect(yield* query(s.db, "SELECT wait_id FROM subagent_waits")).toStrictEqual([])
        expect(yield* query(s.db, "SELECT run_state,flow_id FROM threads WHERE id=?", [child.id])).toEqual([
          { run_state: "running", flow_id: serving?.flow_id },
        ])
        expect(yield* exists(s.at("tool-aborted-remote"))).toBe(false)
      } finally {
        yield* touch(s.at("release-remote"))
        yield* touch(s.at("release-result"))
      }
      expect(yield* remote.exit, remote.err.join("\n")).toBe(0)
      yield* parent.exit
      expect(yield* query(s.db, "SELECT run_reason FROM threads WHERE id=?", [child.id])).toEqual([
        { run_reason: "session_stop" },
      ])
    }).pipe(Effect.timeout("45 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  50_000
)

it.effect("abort preserves a local direct run whose flow differs from the bound session's participating flow", () => {
  const held = heldChild()
  const env = upwardSetup([{ text: "Awaiting approval" }], {
    tools: { held: held.tool },
    handlers: {
      delegate: defineHandler({
        execute: async (s) => {
          await s.invokeTool("subagent_create", createCall("asker").arguments)
        },
      }),
    },
    setup: {
      agent: {
        sideA: {
          handler: "delegate",
          subagents: [{ agent: "asker", blocking: true, parentCommunication: "explicit" }],
        },
        sideB: { human: true },
      },
    },
  })
  return Effect.gen(function* () {
    const parent = yield* startParent
    const sql = yield* SqlClient
    yield* waitUntil(
      parent,
      Effect.map(sql`SELECT id FROM threads WHERE parent_id=${parent.id} AND session_due='b'`, (r) => r.length === 1)
    )
    const [child] = yield* children(parent.id)
    expect.assert(child, "The parent returned before the approval gate")
    const rest = yield* stateAtRest(child.id)
    const direct = yield* Effect.forkScoped(Effect.promise(() => rest.invokeTool("held", {})))
    yield* Effect.promise(() => held.entered.opened)
    const serving = yield* row(child.id)
    expect(serving?.flow_id).not.toBe(serving?.session_flow)
    expect(yield* childWaits(child.id)).toMatchObject([{ session_id: serving?.session_id }])
    yield* abortParent(parent)
    expect(held.aborted).toStrictEqual([])
    expect(yield* row(child.id)).toMatchObject({ run_state: "running", flow_id: serving?.flow_id })
    expect(yield* childWaits(child.id)).toStrictEqual([])
    held.release.release()
    expect((yield* Fiber.join(direct)).status).toBe("success")
  }).pipe(Effect.ensuring(Effect.sync(held.release.release)), Effect.provide(env.layer))
})

it.effect("local descendant cancellations observe the committed cascade before the next poll", () => {
  const release = gate()
  const reached = gate()
  const states: unknown[] = []
  let entrants = 0
  let inspect: () => void = () => {}
  const held = fnTool(async (s) => {
    const signal = s.execution?.abortSignal
    const seen = gate()
    const onAbort = () => {
      inspect()
      seen.release()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    if (++entrants === 2) {
      reached.release()
    }
    try {
      await Promise.race([release.opened, seen.opened])
    } finally {
      signal?.removeEventListener("abort", onAbort)
    }
  })
  return withDatabaseFile((file) =>
    Effect.gen(function* () {
      const { branch, grand } = yield* tree
      const read = Effect.runSyncWith(yield* Layer.build(SqliteLive({ filename: file })))
      const snapshot = SqlClient.use(
        (sql) => sql`SELECT terminated_at,run_state,run_reason FROM threads WHERE id IN (${branch},${grand})`
      )
      inspect = () => states.push(read(snapshot))
      const children = yield* Effect.forkScoped(
        Effect.all([sendMessage(branch, "go"), sendMessage(grand, "go")], { concurrency: 2 })
      )
      yield* Effect.promise(() => reached.opened)
      const state = yield* stateAtRest(branch)
      yield* Effect.promise(() => state.terminate())
      const stamp = (yield* row(branch))?.terminated_at
      // TestClock has never advanced. Waiting for a later control poll to notice this local grandchild is too late.
      expect(states).toEqual(
        [1, 2].map(() => [1, 2].map(() => ({ terminated_at: stamp, run_state: "idle", run_reason: "aborted" })))
      )
      release.release()
      yield* Fiber.join(children)
    }).pipe(
      Effect.ensuring(Effect.sync(release.release)),
      Effect.provide(upwardSetup([calls("held"), calls("held")], { tools: { held }, layer: { filename: file } }).layer)
    )
  )
})
