import { expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, definePrompt, defineTool } from "@standardagents/spec"
import type { SubagentRelationship, ThreadState } from "@standardagents/spec"
import { Effect, Fiber, FileSystem, Layer, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { validate } from "#runtime/registry/validate.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { fixture } from "#runtime/test/cli/chat-process.ts"
import { query, setupWithPrefix, spawn, spindle, until } from "#runtime/test/cli/processes.ts"
import { createCall, createChild, invoke } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { plainSelectAt } from "#runtime/test/store/env-rows.ts"

const notebook = "private-ledger-48152"
const names = { LABEL: "Public notebook", ABOUT: "Team records", ENABLED: "yes", WORK_ID: notebook }
const worker = (name: string, subagents: SubagentRelationship[] = []) =>
  defineAgent({
    name,
    sideA: { prompt: "assistant", stopOnResponse: true, subagents },
    sideB: { human: true },
    hooks: ["start", "child", "check_scope"],
  })
// manual back-edge in the diamond
const leaf = worker("leaf", [{ agent: "hub" }])
const branch = worker("branch", [
  { agent: "leaf", optional: "ENABLED", immediate: { nameEnv: "LABEL", scopedEnv: ["WORK_ID"] } },
])
const group: SubagentRelationship[] = [
  {
    agent: "branch",
    scopedEnv: ["LABEL", "WORK_ID"],
    immediate: { nameEnv: "LABEL", descriptionEnv: "ABOUT", scopedEnv: ["ENABLED", "WORK_ID", "ABOUT"] },
  },
  { agent: "leaf", as: "hidden_leaf", hidden: true, immediate: true },
  { agent: "leaf", as: "disabled", optional: "ABSENT", immediate: true },
]
const hub = {
  ...worker("hub", group),
  env: names,
  sideB: {
    handler: "idle",
    subagents: [
      {
        agent: "leaf",
        as: "last",
        scopedEnv: ["WORK_ID"],
        description: `for ${notebook}`,
        immediate: { nameEnv: "UNSET_LABEL", descriptionEnv: "UNSET_ABOUT" },
      },
    ],
  },
}
const quiet = (id: string) => ThreadSupervisor.use((s) => s.awaitQuiet(id))

const rowsOf = (db: string) =>
  query(
    db,
    `SELECT t.id,t.parent_id,s.relationship,s.side,s.thread_name,s.description,
  s.spawn_group_id,t.arguments,t.creation_arguments,t.initialized_at,t.session_turns
  FROM subagents s JOIN threads t ON t.id=s.reference ORDER BY s.rowid`,
  )
type Tree = Effect.Success<ReturnType<typeof rowsOf>>
interface Snapshot {
  id: string
  children: string[]
  tree: Tree
}
const hooksFor = (db: string) => {
  const snapshots: Snapshot[] = []
  const handles = new Map<string, ThreadState>()
  const events: string[] = []
  const start = defineHook({
    id: "start",
    hook: "after_thread_created",
    execute: async (s) => {
      const starts = await s.getValue("starts")
      await s.setValue("starts", [...(Array.isArray(starts) ? starts : []), s.threadId])
      events.push(`start ${s.threadId}`)
      snapshots.push({
        id: s.threadId,
        children: s.children.map((c) => c.reference),
        tree: await Effect.runPromise(rowsOf(db)),
      })
    },
  })
  const child = defineHook({
    id: "child",
    hook: "after_subagent_created",
    execute: async (s, c) => {
      const own = await s.getChildThread(c.threadId)
      if (!own) {
        throw new Error("not a direct child")
      }
      const [parent] = await Effect.runPromise(
        query(db, "SELECT parent_id,initialized_at FROM threads WHERE id=?", [s.threadId]),
      )
      if (parent?.parent_id !== null && parent?.initialized_at !== null) {
        throw new Error("parent start already acknowledged")
      }
      await c.setValue("parent_saw_me", s.threadId)
      events.push(`${s.threadId} saw ${c.threadId}`)
      handles.set(c.threadId, c)
    },
  })
  const checkScope = defineHook({
    id: "check_scope",
    hook: "after_subagent_created",
    execute: async (_s, c) => {
      const previous = handles.get(c.threadId)
      if (!previous) {
        throw new Error("first hook did not run")
      }
      const status = await previous.setValue("late", "bad").then(
        () => "allowed",
        (error) => error._tag,
      )
      await c.setValue("previous_handle", status)
    },
  })
  return { snapshots, events, hooks: [start, child, checkScope] }
}
const project = (hooks: ExtendedSetup["hooks"]): ExtendedSetup => ({
  provider: new ScriptedProvider(Array.from({ length: 12 }, () => ({ text: "done" }))),
  side: { stopOnResponse: true, subagents: [{ agent: "hub" }] },
  agents: [hub, branch, leaf],
  handlers: { idle: defineHandler({ execute: async () => {} }) },
  hooks,
})
const auditBirths = SqlClient.use((sql) =>
  Effect.gen(function* () {
    yield* sql`CREATE TABLE births(id TEXT,initialized_at INTEGER)`
    yield* sql`CREATE TRIGGER record_birth AFTER INSERT ON threads BEGIN INSERT INTO births VALUES(NEW.id,NEW.initialized_at); END`
    yield* sql`CREATE TABLE admissions(id TEXT)`
    yield* sql`CREATE TRIGGER record_admission AFTER INSERT ON queue BEGIN INSERT INTO admissions VALUES(NEW.thread_id); END`
  }),
)

const assertShape = (owner: string, tree: Tree) => {
  const direct = tree.filter((t) => t.parent_id === owner)
  expect(direct.map((t) => [t.side, t.relationship, t.thread_name, t.description])).toStrictEqual([
    ["a", "branch", names.LABEL, names.ABOUT],
    ["a", "hidden_leaf", "hidden_leaf", ""],
    ["b", "last", "last", "for [redacted]"],
  ])
  const [first] = direct
  expect.assert(first)
  const group = first.spawn_group_id
  expect(group).toStrictEqual(expect.any(String))
  expect(direct.map((t) => t.spawn_group_id)).toStrictEqual([group, group, group])
  const nested = tree.filter((t) => t.parent_id === first.id)
  expect(nested).toMatchObject([{ side: "a", relationship: "leaf", thread_name: names.LABEL }])
  expect(nested[0]?.spawn_group_id).toStrictEqual(expect.any(String))
  expect(nested[0]?.spawn_group_id).not.toBe(group)
  return [...direct, ...nested]
}
const assertChildren = (filename: string, owner: string, tree: Tree) =>
  Effect.gen(function* () {
    const spawned = assertShape(owner, tree)
    for (const t of spawned) {
      expect(t).toMatchObject({
        arguments: "{}",
        creation_arguments: "{}",
        initialized_at: expect.any(Number),
        session_turns: 0,
      })
      expect(yield* query(filename, "SELECT initialized_at FROM births WHERE id=?", [t.id])).toEqual([
        { initialized_at: null },
      ])
      for (const [table, key] of [
        ["admissions", "id"],
        ["messages", "thread_id"],
        ["queue", "thread_id"],
      ]) {
        expect(yield* query(filename, `SELECT * FROM ${table} WHERE ${key}=?`, [t.id])).toStrictEqual([])
      }
      expect(yield* query(filename, "SELECT key,value FROM kv WHERE thread_id=? ORDER BY key", [t.id])).toEqual([
        { key: "parent_saw_me", value: JSON.stringify(t.parent_id) },
        { key: "previous_handle", value: JSON.stringify("HandleExpired") },
        { key: "starts", value: JSON.stringify([t.id]) },
      ])
    }
    const [first, _second, _third, nested] = spawned
    for (const [thread, expected] of [
      [first, names],
      [nested, { WORK_ID: notebook }],
    ] as const) {
      const values = yield* plainSelectAt(
        filename,
        ["name", "value", "type", "transfer"],
        (r) => r.thread_id === thread?.id,
      )
      expect(values).toStrictEqual(
        Object.entries(expected)
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([name, value]) => ({
            name,
            value,
            type: "secret",
            transfer: 1,
          })),
      )
    }
  })

const assertHooks = (owner: string, tree: Tree, observed: ReturnType<typeof hooksFor>) => {
  const spawned = assertShape(owner, tree)
  for (const id of [owner, ...spawned.map((t) => String(t.id))]) {
    const direct = tree.filter((t) => t.parent_id === id)
    const [start, ...rest] = observed.snapshots.filter((s) => s.id === id)
    expect(rest).toStrictEqual([])
    expect(start?.children).toStrictEqual(direct.map((t) => t.id))
    expect(start?.tree.map((t) => t.id)).toStrictEqual(tree.map((t) => t.id))
    expect(observed.events.filter((e) => e === `start ${id}` || e.startsWith(`${id} saw `))).toStrictEqual([
      `start ${id}`,
      ...direct.map((t) => `${id} saw ${t.id}`),
    ])
  }
}

// The normal creation path must wake every new thread itself. Recovery has its own cross-process test.
const normalStarts = (filename: string) =>
  Layer.effect(
    RunStore,
    RunStore.use((runs) => Effect.succeed({ ...runs, treeObligations: () => Effect.succeed([]) })),
  ).pipe(Layer.provideMerge(storeAt(filename)))

for (const entry of ["root", "manual"] as const) {
  it.live(
    `${entry} creation commits the enabled tree before hooks and initializes each empty child once`,
    () =>
      withDatabaseFile((filename) => {
        const observed = hooksFor(filename)
        return Effect.gen(function* () {
          yield* auditBirths
          const root = yield* createThread(entry === "root" ? "hub" : "assistant")
          const owner = entry === "root" ? root.id : yield* createChild(root.id, "hub", "owner", {})
          yield* quiet(root.id)
          const tree = yield* rowsOf(filename)
          expect(tree).toHaveLength(entry === "root" ? 4 : 5)
          yield* assertChildren(filename, owner, tree)
          assertHooks(owner, tree, observed)
          expect((yield* stateAtRest(owner)).children).toMatchObject([
            { relationship: "branch", threadName: names.LABEL, description: names.ABOUT },
            { relationship: "hidden_leaf", threadName: "hidden_leaf" },
            { relationship: "last", description: "for [redacted]" },
          ])
        }).pipe(Effect.provide(makeLayer(project(observed.hooks), { stores: normalStarts(filename) })))
      }).pipe(Effect.timeout("15 seconds")),
    20_000,
  )
}

for (const entry of ["root", "manual"] as const) {
  it.effect(`${entry} creation rolls back earlier siblings and names every missing recursive transfer`, () =>
    withDatabaseFile((filename) => {
      const incomplete = worker("branch", [
        { agent: "leaf", as: "good", immediate: true },
        { agent: "leaf", as: "bad", scopedEnv: ["ABSENT", "ENABLED"], immediate: { scopedEnv: ["MISSING", "ABSENT"] } },
      ])
      const setup = { ...project(hooksFor(filename).hooks), agents: [hub, incomplete, leaf] }
      return Effect.gen(function* () {
        let root: string | undefined
        let failure: unknown
        if (entry === "manual") {
          root = (yield* createThread("assistant")).id
          failure = yield* invoke(root, "subagent_create", createCall("hub", "owner", {}).arguments)
        } else {
          const create = yield* Effect.result(createThread("hub"))
          failure = Result.isFailure(create) ? create.failure.message : "created"
        }
        expect(yield* query(filename, "SELECT id FROM threads")).toEqual(root ? [{ id: root }] : [])
        for (const table of ["subagents", "thread_env", "queue"]) {
          expect(yield* query(filename, `SELECT * FROM ${table}`)).toStrictEqual([])
        }
        if (entry === "manual") {
          expect(failure).toMatchObject({
            status: "error",
            error_code: "subagent_env_required",
            error_data: { missing: ["ABSENT", "MISSING"] },
          })
        } else {
          for (const name of ["ABSENT", "MISSING"]) {
            expect(failure).toContain(name)
          }
        }
      }).pipe(Effect.provide(makeLayer(setup, { filename })))
    }),
  )
}

it.live(
  "CLI validation reports qualified members of immediate self and multi-agent cycles",
  () =>
    Effect.gen(function* () {
      const { gate } = yield* setupWithPrefix("spindle-cycle-check-")
      const cli = yield* spindle(gate, ["validate", fixture("subagents-invalid"), "--json"])
      const code = yield* cli.exit
      const issues = z
        .array(z.object({ code: z.string(), message: z.string(), severity: z.string() }))
        .parse(JSON.parse(cli.out.join("\n")))
      expect(issues.filter((i) => i.severity === "error" && i.code !== "subagent_immediate_cycle")).toStrictEqual([])
      const errors = issues.filter((i) => i.severity === "error" && i.code === "subagent_immediate_cycle")
      expect(errors.some((i) => i.message.includes("standardagent-cycles/solo"))).toBe(true)
      expect(
        errors.some(
          (i) => i.message.includes("standardagent-cycles/first") && i.message.includes("standardagent-cycles/second"),
        ),
      ).toBe(true)
      expect(code).not.toBe(0)
    }).pipe(Effect.timeout("25 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  30_000,
)

for (const entry of ["root", "manual"] as const) {
  it.effect(`${entry} library creation catches an immediate ancestor cycle and rolls back without validation`, () =>
    withDatabaseFile((filename) => {
      const cyclic = worker("branch", [
        { agent: "leaf", immediate: true },
        { agent: "hub", immediate: true },
      ])
      return Effect.gen(function* () {
        let root: string | undefined
        let message: string | undefined
        if (entry === "root") {
          const r = yield* Effect.result(createThread("hub"))
          message = Result.isFailure(r) ? r.failure.message : "created"
        } else {
          root = (yield* createThread("assistant")).id
          message = (yield* invoke(root, "subagent_create", createCall("hub", "owner", {}).arguments)).error
        }
        expect(yield* query(filename, "SELECT id FROM threads")).toEqual(root ? [{ id: root }] : [])
        for (const table of ["subagents", "thread_env", "queue"]) {
          expect(yield* query(filename, `SELECT * FROM ${table}`)).toStrictEqual([])
        }
        expect(message).toMatch(/cycl/iu)
      }).pipe(
        Effect.provide(makeLayer({ ...project(hooksFor(filename).hooks), agents: [hub, cyclic, leaf] }, { filename })),
      )
    }),
  )
}

it.live(
  "a shared diamond target and manual back-edge validate and create distinct leaf threads",
  () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const errors = (yield* validate).issues.filter((i) => i.severity === "error")
        expect(errors).toStrictEqual([])
        const { id } = yield* createThread("hub")
        yield* quiet(id)
        const leaves = yield* query(filename, "SELECT reference FROM subagents WHERE agent='leaf'")
        expect(new Set(leaves.map((r) => r.reference)).size).toBe(3)
      }).pipe(Effect.provide(makeLayer(project(hooksFor(filename).hooks), { filename }))),
    ).pipe(Effect.timeout("15 seconds")),
  20_000,
)

// The real CLI runs in a separate process. Stop it while its transaction is open, or at its first
// post-commit claim. The parent reads the WAL through another connection before and after SIGKILL.
const cutCommand = (cut: string, target: string, args: string[]) => `
import { Effect } from "effect"
import { Command } from "effect/cli"
import { CurrentTransformer } from "effect/sql/Statement"
import { PlatformLive, runMain } from "#platform"
import { spindle } from "#runtime/cli/main.ts"
const [cut, target, args] = ${JSON.stringify([cut, target, args])}
const keepAlive = setInterval(() => {},1000)
let inserted = false
const pause = (statement) => {
  const [sql, parameters] = statement.compile()
  const claim = /^\\s*update\\s+["\u0060]?threads["\u0060]?\\s+set\\s+["\u0060]?run_state/i.test(sql)
  if (inserted && (cut === "inside" || claim)) {
    console.log("holding " + cut)
    return Effect.never
  }
  if (parameters.includes(target) && /^\\s*insert\\s+into\\s+["\u0060]?subagents\\b/i.test(sql)) inserted = true
  return Effect.succeed(statement)
}
Command.runWith(spindle, {version:"test"})(args).pipe(
  Effect.provideService(CurrentTransformer,pause),Effect.provide(PlatformLive),
  Effect.timeout("30 seconds"),Effect.ensuring(Effect.sync(() => clearInterval(keepAlive))),runMain)
`
const crashProject = Effect.gen(function* () {
  const s = yield* setupWithPrefix("spindle-immediate-crash-")
  const fs = yield* FileSystem.FileSystem
  const runtime = new URL("../../", import.meta.url).pathname
  for (const path of ["package.json", "src", "node_modules"]) {
    yield* fs.symlink(runtime + path, s.at(path))
  }
  yield* fs.copy(fixture("subagents"), s.at("defs"))
  yield* fs.symlink(fixture("queue"), s.at("queue"))
  yield* fs.writeFileString(
    s.at("defs/agents/agents/manual_owner.ts"),
    'export default {name:"manual_owner",sideA:{prompt:"lead",stopOnResponse:true,subagents:[{agent:"hub"},{agent:"asker"}]},sideB:{human:true}}',
  )
  const script = (name: string, responses: unknown[]) => fs.writeFileString(s.at(name), JSON.stringify({ responses }))
  yield* script("normal.json", [{ text: "quiet" }])
  yield* script("manual.json", [{ toolCalls: [createCall("hub", "owner", {})] }, { text: "done" }])
  const flags = (file: string) => ["--dir", s.at("defs"), "--db", s.db, "--script", s.at(file)]
  return { ...s, flags }
})
const killAt = (s: Effect.Success<typeof crashProject>, cut: "inside" | "start", args: string[], target = "hub_leaf") =>
  Effect.gen(function* () {
    yield* (yield* FileSystem.FileSystem).writeFileString(s.at("cut.mjs"), cutCommand(cut, target, args))
    const child = yield* spawn(s.gate, s.at("cut.mjs"), [])
    const exit = yield* Effect.forkScoped(child.exit)
    yield* until(
      "SQL cut or CLI completion",
      Effect.sync(() => child.out.includes(`holding ${cut}`) || !!exit.pollUnsafe()),
    )
    expect(child.out, [...child.out, ...child.err].join("\n")).toContain(`holding ${cut}`)
    const atCut = yield* rowsOf(s.db)
    yield* child.signal("SIGKILL")
    expect(yield* Fiber.join(exit)).not.toBe(0)
    return atCut
  })
const integrity = (db: string) =>
  Effect.gen(function* () {
    expect(yield* query(db, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    expect(yield* query(db, "PRAGMA foreign_key_check")).toStrictEqual([])
  })
for (const entry of ["root", "manual"] as const) {
  it.live(
    `SIGKILL inside ${entry} creation leaves no part of the attempted subtree`,
    () =>
      Effect.gen(function* () {
        const s = yield* crashProject
        yield* SqlClient.use((sql) => sql`SELECT 1`).pipe(Effect.provide(storeAt(s.db)))
        let root: string | undefined
        if (entry === "manual") {
          const start = yield* spindle(s.gate, ["run", "manual_owner", "-m", "seed", ...s.flags("normal.json")])
          expect(yield* start.exit, start.err.join("\n")).toBe(0)
          root = String((yield* query(s.db, "SELECT id FROM threads WHERE agent_id='manual_owner'"))[0]?.id)
        }
        const args = root
          ? ["send", root, "-m", "create", ...s.flags("manual.json")]
          : ["run", "hub", "-m", "go", ...s.flags("normal.json")]
        expect(yield* killAt(s, "inside", args)).toStrictEqual([])
        expect(yield* query(s.db, "SELECT id FROM threads")).toEqual(root ? [{ id: root }] : [])
        expect(yield* rowsOf(s.db)).toStrictEqual([])
        expect(yield* query(s.db, "SELECT * FROM thread_env")).toStrictEqual([])
        yield* integrity(s.db)
      }).pipe(Effect.timeout("38 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
}

const recoveryState = (db: string) =>
  query(
    db,
    `SELECT t.id,t.parent_id,t.agent_id,t.run_state,t.flow_id,t.initialized_at,t.session_turns,
  (SELECT value FROM kv WHERE thread_id=t.id AND key='starts') AS starts,
  (SELECT count(*) FROM queue WHERE thread_id=t.id) AS queued,
  (SELECT count(*) FROM messages WHERE thread_id=t.id) AS messages FROM threads t WHERE t.parent_id IS NOT NULL ORDER BY t.id`,
  )

it.live(
  "SIGKILL after commit leaves three empty start obligations that the next CLI initializes once",
  () =>
    Effect.gen(function* () {
      const s = yield* crashProject
      const atCut = yield* killAt(s, "start", ["run", "hub", "-m", "go", ...s.flags("normal.json")])
      expect(atCut.map((t) => t.relationship).toSorted()).toStrictEqual(["hub_branch", "hub_leaf", "sibling"])
      const rows = yield* recoveryState(s.db)
      expect(rows).toHaveLength(3)
      for (const row of rows) {
        expect(row).toMatchObject({
          run_state: "idle",
          flow_id: null,
          initialized_at: null,
          starts: null,
          session_turns: 0,
          queued: 0,
          messages: 0,
        })
      }
      const root = String((yield* query(s.db, "SELECT id FROM threads WHERE agent_id='hub'"))[0]?.id)
      let first: Tree | undefined
      for (const message of ["take over", "reopen"]) {
        const open = yield* spindle(s.gate, ["send", root, "-m", message, ...s.flags("normal.json")])
        expect(yield* open.exit, open.err.join("\n")).toBe(0)
        const state = yield* recoveryState(s.db)
        expect(state.map((r) => r.id)).toStrictEqual(rows.map((r) => r.id))
        for (const row of state) {
          expect(row).toMatchObject({
            starts: JSON.stringify([row.id]),
            initialized_at: expect.any(Number),
            session_turns: 0,
            queued: 0,
            messages: 0,
          })
        }
        if (first) {
          expect(state).toStrictEqual(first)
        }
        first = state
      }
      yield* integrity(s.db)
    }).pipe(Effect.timeout("48 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  55_000,
)

it.live(
  "a blocking singleton continuation and handoff preserve the immediate children created at birth",
  () =>
    withDatabaseFile((filename) => {
      const answer = defineHandler({
        execute: async (s, m) => {
          await s.stopSession({ result: m.content ?? "" })
        },
      })
      const child = defineAgent({
        name: "responder",
        sideA: { handler: "answer", subagents: [{ agent: "leaf", immediate: true }] },
        sideB: { human: true },
      })
      const other = {
        ...worker("other", [{ agent: "leaf", as: "handoff_leaf", immediate: true }]),
        exposeAsTool: true,
        toolDescription: "Take over",
      }
      const setup: ExtendedSetup = {
        provider: new ScriptedProvider([{ text: "done" }]),
        side: {
          stopOnResponse: true,
          subagents: [
            {
              agent: "responder",
              blocking: true,
              maxInstances: 1,
              parentCommunication: "explicit",
              initUserMessageProperty: "topic",
            },
          ],
        },
        agents: [child, other, leaf],
        hooks: hooksFor(filename).hooks,
        handlers: { answer },
      }
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        let original: unknown
        for (const request of ["first", "second"]) {
          const response = yield* invoke(
            id,
            "subagent_create",
            createCall("responder", "singleton", { topic: request }).arguments,
          )
          expect(response, response.error).toMatchObject({ status: "success", result: request })
          yield* quiet(id)
          const rows = yield* query(filename, "SELECT reference,agent,spawn_group_id FROM subagents ORDER BY rowid")
          expect(rows).toMatchObject([{ agent: "responder" }, { agent: "leaf", spawn_group_id: expect.any(String) }])
          if (original) {
            expect(rows).toStrictEqual(original)
          }
          original = rows
        }
        const handoff = yield* invoke(id, "other")
        expect(handoff, handoff.error).toMatchObject({ status: "success" })
        expect(yield* query(filename, "SELECT agent_id FROM threads WHERE id=?", [id])).toEqual([{ agent_id: "other" }])
        expect(
          yield* query(filename, "SELECT reference,agent,spawn_group_id FROM subagents ORDER BY rowid"),
        ).toStrictEqual(original)
      }).pipe(Effect.provide(makeLayer(setup, { filename })))
    }).pipe(Effect.timeout("20 seconds")),
  25_000,
)

it.live(
  "control: the SIGKILL gates bracket an ordinary child commit",
  () =>
    Effect.gen(function* () {
      const s = yield* crashProject
      const seed = yield* spindle(s.gate, ["run", "manual_owner", "-m", "seed", ...s.flags("normal.json")])
      expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
      const [parent] = yield* query(s.db, "SELECT id FROM threads")
      expect.assert(parent)
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(
        s.at("ordinary.json"),
        JSON.stringify({ responses: [{ toolCalls: [createCall("asker", "one", {})] }, { text: "done" }] }),
      )
      const args = ["send", String(parent.id), "-m", "create", ...s.flags("ordinary.json")]
      expect(yield* killAt(s, "inside", args, "asker")).toStrictEqual([])
      expect(yield* rowsOf(s.db)).toStrictEqual([])
      const committed = yield* killAt(s, "start", args, "asker")
      expect(committed).toMatchObject([{ relationship: "asker", initialized_at: null }])
      expect(yield* rowsOf(s.db)).toStrictEqual(committed)
    }).pipe(Effect.timeout("45 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  50_000,
)

it.effect("a manual create fences the parent after inserting its immediate descendants", () =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const sql = yield* SqlClient
      yield* sql`CREATE TABLE creating_parent(id TEXT)`
      yield* sql`INSERT INTO creating_parent VALUES(${id})`
      // Displace the active caller on the last immediate insert. Rolling back its subtree restores its flow too.
      yield* sql`CREATE TRIGGER displace_creation AFTER INSERT ON subagents WHEN NEW.relationship='last'
      BEGIN UPDATE threads SET flow_id='displaced' WHERE id IN (SELECT id FROM creating_parent); END`
      const caller = yield* stateAtRest(id)
      const problem = yield* Effect.promise(() =>
        caller.invokeTool("subagent_create", createCall("hub", "owner", {}).arguments).then(
          (r) => r.error ?? r.status,
          (error) => String(error),
        ),
      )
      expect(yield* query(filename, "SELECT id FROM threads")).toEqual([{ id }])
      expect(yield* rowsOf(filename)).toStrictEqual([])
      for (const table of ["thread_env", "queue"]) {
        expect(yield* query(filename, `SELECT * FROM ${table}`)).toStrictEqual([])
      }
      expect(problem).toMatch(/flow|superseded|expired|authority|execution.*ended|lost the execution/iu)
    }).pipe(Effect.provide(makeLayer(project(hooksFor(filename).hooks), { filename }))),
  ),
)

it.live(
  "a reopened child announces its durable immediate children after its definition drops the relationship",
  () =>
    withDatabaseFile((filename) => {
      const track = defineHook({
        id: "track",
        hook: "after_subagent_created",
        execute: async (s, c) => {
          const [own] = await Effect.runPromise(
            query(filename, "SELECT initialized_at FROM threads WHERE id=?", [s.threadId]),
          )
          await s.setValue("announced", {
            leaf: c.threadId,
            initialized: own === undefined ? "missing" : own.initialized_at,
          })
        },
      })
      const layer = (immediate: boolean) =>
        makeLayer(
          {
            provider: new ScriptedProvider([{ text: "done" }]),
            side: { stopOnResponse: true, subagents: [{ agent: "branch", immediate: true }] },
            agents: [
              { ...worker("branch", [{ agent: "leaf", immediate }]), hooks: ["track"] },
              { ...worker("leaf"), hooks: [] },
            ],
            hooks: [track],
          },
          { filename },
        )
      return Effect.gen(function* () {
        const root = yield* Effect.gen(function* () {
          yield* ThreadSupervisor.use((s) => s.stopAll)
          return (yield* createThread("assistant")).id
        }).pipe(Effect.provide(layer(true)))
        expect(
          yield* query(filename, "SELECT agent_id,initialized_at FROM threads WHERE parent_id IS NOT NULL"),
        ).toEqual([
          { agent_id: "branch", initialized_at: null },
          { agent_id: "leaf", initialized_at: null },
        ])
        yield* Effect.gen(function* () {
          yield* stateAtRest(root)
          yield* quiet(root)
        }).pipe(Effect.provide(layer(false)))
        const [branch] = yield* query(filename, "SELECT id,initialized_at FROM threads WHERE agent_id='branch'")
        const [leaf] = yield* query(filename, "SELECT id FROM threads WHERE agent_id='leaf'")
        expect(branch?.initialized_at).toStrictEqual(expect.any(Number))
        expect(yield* query(filename, "SELECT key,value FROM kv WHERE thread_id=?", [branch?.id])).toEqual([
          { key: "announced", value: JSON.stringify({ leaf: leaf?.id, initialized: null }) },
        ])
      })
    }).pipe(Effect.timeout("15 seconds")),
  20_000,
)

it.effect("immediate display fields redact the parent's other transfers and the caller's and registry's secrets", () =>
  withDatabaseFile((filename) => {
    const callerSecret = "caller-secret-77"
    const registrySecret = "registry91key"
    const workId = "ledger-48152-x"
    const text = (name: string) => ({ name, type: "text" as const, required: false, description: name })
    const page = (name: string, extra: object = {}) =>
      definePrompt({ name, model: "scripted", prompt: "Hold.", toolDescription: name, ...extra })
    const holder = defineAgent({
      name: "holder",
      sideA: {
        prompt: "holder_page",
        stopOnResponse: true,
        subagents: [
          {
            agent: "member",
            as: "named",
            scopedEnv: ["WORK_ID"],
            immediate: { nameEnv: "LABEL", descriptionEnv: "ABOUT" },
          },
          { agent: "member", as: `keeper_${registrySecret}`, immediate: true },
        ],
      },
      sideB: { human: true },
    })
    const member = defineAgent({
      name: "member",
      title: `Member ${callerSecret}`,
      toolDescription: `Works on ${registrySecret}`,
      sideA: { prompt: "member_page", stopOnResponse: true },
      sideB: { human: true },
    })
    const other = defineAgent({
      name: "other",
      env: { KEY: registrySecret },
      sideA: { prompt: "member_page", stopOnResponse: true },
      sideB: { human: true },
    })
    const setup: ExtendedSetup = {
      provider: new ScriptedProvider([]),
      agents: [holder, member, other],
      prompts: [
        page("holder_page", {
          variables: [text("LABEL"), text("ABOUT"), text("WORK_ID")],
          env: { LABEL: `Label ${workId}`, ABOUT: `About ${callerSecret}`, WORK_ID: workId },
        }),
        page("member_page"),
      ],
    }
    return Effect.gen(function* () {
      yield* createThread("holder", { secrets: new Set([callerSecret]) })
      expect(yield* query(filename, "SELECT title,description,thread_name FROM subagents ORDER BY rowid")).toEqual([
        { title: "Member [redacted]", description: "About [redacted]", thread_name: "Label [redacted]" },
        { title: "Member [redacted]", description: "Works on [redacted]", thread_name: "keeper_[redacted]" },
      ])
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)

for (const source of ["only", "transfer", "caller", "registry", "row"] as const) {
  it.effect(
    source === "only"
      ? "an immediate promotion shows a secret-typed value that only its own name classifies"
      : `an immediate promotion redacts a secret-typed value that ${{ transfer: "another transfer", caller: "the caller", registry: "another registry agent", row: "a manual creator's row of another name" }[source]} also holds`,
    () =>
      withDatabaseFile((filename) => {
        const [label, about] = ["label-value-3141", "about-value-2718"]
        const page = (name: string, extra: object = {}) =>
          definePrompt({ name, model: "scripted", prompt: "Hold.", toolDescription: name, ...extra })
        const agent = (name: string, prompt: string, subagents: SubagentRelationship[] = []) =>
          defineAgent({ name, sideA: { prompt, stopOnResponse: true, subagents }, sideB: { human: true } })
        const text = (name: string) => ({ name, type: "text" as const, required: false, description: name })
        const transfer = source === "transfer"
        const promoted: SubagentRelationship = {
          agent: "member",
          ...(transfer && { scopedEnv: ["WORK_ID", "NOTE"] }),
          immediate: { nameEnv: "LABEL", descriptionEnv: "ABOUT" },
        }
        const setup: ExtendedSetup = {
          provider: new ScriptedProvider([]),
          side: { subagents: [{ agent: "holder" }] },
          agents: [
            agent("holder", "holder_page", [promoted]),
            agent("member", "member_page"),
            ...(source === "registry" ? [{ ...agent("other", "member_page"), env: { KEY: label, KEY2: about } }] : []),
          ],
          prompts: [
            page("holder_page", {
              env: { LABEL: label, ABOUT: about, ...(transfer && { WORK_ID: label, NOTE: about }) },
              ...(transfer && { variables: [text("WORK_ID"), text("NOTE")] }),
            }),
            page("member_page"),
          ],
        }
        return Effect.gen(function* () {
          if (source === "row") {
            const { id } = yield* createThread("assistant")
            const creator = yield* stateAtRest(id)
            yield* Effect.promise(async () => {
              await creator.setEnv("KEY", label, { type: "secret" })
              await creator.setEnv("KEY2", about, { type: "secret" })
            })
            yield* invoke(id, "subagent_create", { agent: "holder", name: "holder" })
          } else {
            yield* createThread("holder", { secrets: new Set(source === "caller" ? [label, about] : []) })
          }
          const member = "SELECT thread_name,description FROM subagents WHERE relationship='member'"
          expect(yield* query(filename, member)).toEqual([
            source === "only"
              ? { thread_name: label, description: about }
              : { thread_name: "[redacted]", description: "[redacted]" },
          ])
        }).pipe(Effect.provide(makeLayer(setup, { filename })))
      }),
  )
}

for (const required of [false, true]) {
  it.effect(
    `an immediate child ${required ? "refuses a missing required input" : "renders its schema's default"} before dispatch`,
    () => {
      const page = definePrompt({
        name: "page",
        model: "scripted",
        toolDescription: "worker",
        requiredSchema: z.object({ format: required ? z.string() : z.string().default("plain") }),
        prompt: [
          { type: "text", content: "Format=" },
          { type: "env", property: "format" },
          { type: "text", content: "." },
        ],
      })
      const provider = new ScriptedProvider([{ text: "done" }])
      const setup: ExtendedSetup = {
        provider,
        agents: [
          defineAgent({ name: "worker", sideA: { prompt: "page", stopOnResponse: true }, sideB: { human: true } }),
        ],
        prompts: [page],
        side: {
          stopOnResponse: true,
          subagents: [{ agent: "worker", immediate: true, parentCommunication: "explicit" }],
        },
      }
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        const [child] = (yield* stateAtRest(id)).children
        const run = yield* sendMessage(String(child?.reference), "go")
        if (required) {
          expect(provider.requests).toHaveLength(0)
          expect(run.outcome).toMatchObject({
            status: "failed",
            error: { message: expect.stringContaining("requiredSchema") },
          })
        } else {
          expect(JSON.stringify(provider.requests[0]?.messages[0])).toContain("Format=plain.")
        }
      }).pipe(Effect.provide(makeLayer(setup)))
    },
  )
}

// Recheck 2 F6: an unrelated agent classifying the same variable name (equal or substring) and a manual run's own
// caller-supplied secrets must both still redact promoted immediate display fields.
for (const source of ["same-name equality", "same-name substring", "manual run option"] as const) {
  it.effect(`an immediate promotion redacts an independent secret from ${source}`, () =>
    withDatabaseFile((filename) => {
      const label = "paper-kite"
      const about = "garden-map"
      const prefix = source === "same-name substring" ? "Display " : ""
      const manual = source === "manual run option"
      const page = (name: string, extra: object = {}) =>
        definePrompt({ name, model: "scripted", prompt: "Hold.", toolDescription: name, ...extra })
      const agent = (name: string, prompt: string, subagents: SubagentRelationship[] = []) =>
        defineAgent({ name, sideA: { prompt, stopOnResponse: true, subagents }, sideB: { human: true } })
      const setup: ExtendedSetup = {
        provider: new ScriptedProvider(
          manual ? [{ toolCalls: [createCall("holder", "holder", {})] }, { text: "done" }] : [],
        ),
        side: { stopOnResponse: true, subagents: [{ agent: "holder" }] },
        agents: [
          agent("holder", "holder_page", [
            { agent: "member", immediate: { nameEnv: "LABEL", descriptionEnv: "ABOUT" } },
          ]),
          agent("member", "member_page"),
          ...(manual ? [] : [{ ...agent("other", "member_page"), env: { LABEL: label, ABOUT: about } }]),
        ],
        prompts: [page("holder_page", { env: { LABEL: prefix + label, ABOUT: prefix + about } }), page("member_page")],
      }
      return Effect.gen(function* () {
        if (manual) {
          const { id } = yield* createThread("assistant")
          yield* sendMessage(id, "Start", { secrets: new Set([label, about]) })
        } else {
          yield* createThread("holder")
        }
        const member = "SELECT thread_name,description FROM subagents WHERE relationship='member'"
        expect(yield* query(filename, member)).toEqual([
          { thread_name: `${prefix}[redacted]`, description: `${prefix}[redacted]` },
        ])
      }).pipe(Effect.provide(makeLayer(setup, { filename })))
    }),
  )
}

// Codex P1 on PR #70: a secret row rotated away earlier in the same execution stays in the run's secret set and must
// still redact an immediate child's promoted nameEnv/descriptionEnv even when resolved through a text-declared default.
it.effect("an immediate promotion redacts a secret that the parent rotated away earlier in the same run", () =>
  withDatabaseFile((filename) => {
    const oldLabel = "rotated-label-1234"
    const oldAbout = "rotated-about-5678"
    const text = (name: string) => ({ name, type: "text" as const, required: false, description: name })
    const rotateAndSpawn = defineTool({
      description: "Set secrets, rotate them, then create holder",
      execute: async (state) => {
        await state.setEnv("API_KEY", oldLabel, { type: "secret" })
        await state.setEnv("API_KEY", "replacement-key-9999", { type: "secret" })
        await state.setEnv("API_DESC", oldAbout, { type: "secret" })
        await state.setEnv("API_DESC", "replacement-desc-8888", { type: "secret" })
        return state.invokeTool("subagent_create", { agent: "holder", name: "holder" })
      },
    })
    const holderPage = definePrompt({
      name: "holder_page",
      model: "scripted",
      prompt: "Hold.",
      toolDescription: "holder_page",
      variables: [text("LABEL"), text("ABOUT")],
      env: { LABEL: oldLabel, ABOUT: oldAbout },
    })
    const memberPage = definePrompt({ name: "member_page", model: "scripted", prompt: "Hold.", toolDescription: "m" })
    const holder = defineAgent({
      name: "holder",
      sideA: {
        prompt: "holder_page",
        stopOnResponse: true,
        subagents: [{ agent: "member", immediate: { nameEnv: "LABEL", descriptionEnv: "ABOUT" } }],
      },
      sideB: { human: true },
    })
    const member = defineAgent({
      name: "member",
      sideA: { prompt: "member_page", stopOnResponse: true },
      sideB: { human: true },
    })
    const setup: ExtendedSetup = {
      provider: new ScriptedProvider([
        { toolCalls: [{ id: "c1", name: "rotate_and_spawn", arguments: {} }] },
        { text: "done" },
      ]),
      side: { stopOnResponse: true, subagents: [{ agent: "holder" }] },
      tools: { rotate_and_spawn: rotateAndSpawn },
      agents: [holder, member],
      prompts: [holderPage, memberPage],
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* sendMessage(id, "Go")
      const rows = yield* query(filename, "SELECT thread_name,description FROM subagents WHERE relationship='member'")
      expect(rows).toEqual([{ thread_name: "[redacted]", description: "[redacted]" }])
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)

// Copilot Thread 3 on PR #70: undeclared instanceEnv() reads and env() reads of secret rows later rotated away must keep
// their provenance so they still redact a secret-typed immediate nameEnv/descriptionEnv default with the same value.
it.effect("an immediate promotion redacts an undeclared instanceEnv credential read earlier in the run", () =>
  withDatabaseFile((filename) => {
    const labelCred = "undeclared-label-42"
    const aboutCred = "undeclared-about-99"
    const readAndSpawn = defineTool({
      description: "Read undeclared instance credential then create holder",
      execute: async (state) => {
        await state.instanceEnv?.("UNDECLARED_LABEL")
        await state.instanceEnv?.("UNDECLARED_ABOUT")
        return state.invokeTool("subagent_create", { agent: "holder", name: "holder" })
      },
    })
    const holderPage = definePrompt({
      name: "holder_page",
      model: "scripted",
      prompt: "Hold.",
      toolDescription: "holder_page",
      env: { LABEL: labelCred, ABOUT: aboutCred },
    })
    const memberPage = definePrompt({ name: "member_page", model: "scripted", prompt: "Hold.", toolDescription: "m" })
    const holder = defineAgent({
      name: "holder",
      sideA: {
        prompt: "holder_page",
        stopOnResponse: true,
        subagents: [{ agent: "member", immediate: { nameEnv: "LABEL", descriptionEnv: "ABOUT" } }],
      },
      sideB: { human: true },
    })
    const member = defineAgent({
      name: "member",
      sideA: { prompt: "member_page", stopOnResponse: true },
      sideB: { human: true },
    })
    const setup: ExtendedSetup = {
      provider: new ScriptedProvider([
        { toolCalls: [{ id: "c1", name: "read_and_spawn", arguments: {} }] },
        { text: "done" },
      ]),
      side: { stopOnResponse: true, subagents: [{ agent: "holder" }] },
      tools: { read_and_spawn: readAndSpawn },
      agents: [holder, member],
      prompts: [holderPage, memberPage],
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* sendMessage(id, "Go")
      const rows = yield* query(filename, "SELECT thread_name,description FROM subagents WHERE relationship='member'")
      expect(rows).toEqual([{ thread_name: "[redacted]", description: "[redacted]" }])
    }).pipe(
      Effect.provide(
        makeLayer(setup, {
          filename,
          instanceEnv: { UNDECLARED_LABEL: labelCred, UNDECLARED_ABOUT: aboutCred },
        }),
      ),
    )
  }),
)

// Copilot Thread 4 on PR #70: in a root -> A -> B -> C immediate chain, a text-declared value transferred only into A
// must still be carried through B so C's display fields (title/description/thread_name) redact it.
it.effect("a deeper immediate descendant redacts a text value transferred only to an earlier ancestor", () =>
  withDatabaseFile((filename) => {
    const color = "cobalt-horizon-77"
    const text = (name: string) => ({ name, type: "text" as const, required: false, description: name })
    const page = (name: string, extra: object = {}) =>
      definePrompt({ name, model: "scripted", prompt: "Hold.", toolDescription: name, ...extra })
    const a = defineAgent({
      name: "node_a",
      sideA: { prompt: "p_a", stopOnResponse: true, subagents: [{ agent: "node_b", immediate: true }] },
      sideB: { human: true },
    })
    const b = defineAgent({
      name: "node_b",
      title: `B ${color}`,
      sideA: { prompt: "p_b", stopOnResponse: true, subagents: [{ agent: "node_c", immediate: true }] },
      sideB: { human: true },
    })
    const c = defineAgent({
      name: "node_c",
      title: `C ${color}`,
      sideA: { prompt: "p_c", stopOnResponse: true },
      sideB: { human: true },
    })
    const setup: ExtendedSetup = {
      provider: new ScriptedProvider([]),
      agent: { env: { COLOR: color } },
      prompt: { variables: [text("COLOR")] },
      side: { subagents: [{ agent: "node_a", immediate: true, scopedEnv: ["COLOR"] }] },
      agents: [a, b, c],
      prompts: [page("p_a"), page("p_b"), page("p_c")],
    }
    return Effect.gen(function* () {
      yield* createThread("assistant")
      const rows = yield* query(
        filename,
        "SELECT relationship,title FROM subagents WHERE relationship IN ('node_b','node_c') ORDER BY rowid",
      )
      expect(rows).toEqual([
        { relationship: "node_b", title: "B [redacted]" },
        { relationship: "node_c", title: "C [redacted]" },
      ])
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)
