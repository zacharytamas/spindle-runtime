import { expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import type { Layer, Scope } from "effect"
import { PlatformLive } from "#platform"
import { chat, fixture, prompt } from "#runtime/test/cli/chat-process.ts"
import { exists, query, setupWithPrefix, spindle, threadIn, touch, until } from "#runtime/test/cli/processes.ts"

const dir = fixture("subagents")
const flags = ["--dir", dir]
const setup = setupWithPrefix("spindle-m3b-tree-")
const scenario = (
  name: string,
  body: () => Effect.Effect<void, unknown, Layer.Success<typeof PlatformLive> | Scope.Scope>,
) => it.live(name, () => body().pipe(Effect.timeout("35 seconds"), Effect.scoped, Effect.provide(PlatformLive)), 40_000)
const writeScript = (path: string, byModel: Record<string, { responses: readonly unknown[]; repeat?: boolean }>) =>
  FileSystem.FileSystem.use((fs) =>
    fs.writeFileString(
      path,
      JSON.stringify({ responses: byModel.lead?.responses ?? [{ text: "default reply" }], byModel }),
    ),
  )
const call = (name: string, args: Record<string, unknown>) => ({ name, arguments: args })
const create = (agent: string, name: string) => call("subagent_create", { agent, name, arguments: { topic: name } })
const hold = (name: string, watch = true) => ({ toolCalls: [call("hold", { name, watch })] })
for (const file of [false, true]) {
  scenario(
    `decision 5 run prints the prefixed child reply before returning on ${file ? "a file database" : ":memory:"}`,
    () =>
      Effect.gen(function* () {
        const { gate, db } = yield* setup
        const run = yield* spindle(gate, [
          "run",
          "lead",
          "-m",
          "go",
          ...flags,
          "--script",
          `${dir}/scripts/01-spawn.json`,
          "--db",
          file ? db : ":memory:",
        ])
        expect(yield* run.exit, run.err.join("\n")).toBe(0)
        expect(run.out.join("\n")).toMatch(/\[r1\].*Tidal reply\./u)
        if (file) {
          expect(yield* query(db, "SELECT run_state FROM threads WHERE parent_id IS NOT NULL")).toEqual([
            { run_state: "idle" },
          ])
        }
      }),
  )
}
scenario("decision 5 a lead with no child work returns as soon as its own run settles", () =>
  Effect.gen(function* () {
    const { gate } = yield* setup
    const alone = yield* spindle(gate, [
      "run",
      "lead",
      "-m",
      "go",
      ...flags,
      "--script",
      `${dir}/scripts/09-takeover.json`,
    ])
    expect(yield* alone.exit, alone.err.join("\n")).toBe(0)
    expect(alone.out.join("\n")).toContain("Lead settled.")
  }),
)
const siblings = Effect.gen(function* () {
  const scope = yield* setup
  const { db, gate, at } = scope
  yield* writeScript(at("seed.json"), {
    lead: { responses: [{ toolCalls: [create("asker", "r1"), create("asker", "r2")] }, { text: "created" }] },
    asker: { responses: [{ text: "ready" }], repeat: true },
  })
  const seed = yield* spindle(gate, ["run", "lead", "-m", "go", ...flags, "--db", db, "--script", at("seed.json")])
  expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
  const id = yield* threadIn(seed)
  const children = yield* query(db, "SELECT id FROM threads WHERE parent_id=? ORDER BY rowid", [id])
  expect(children).toHaveLength(2)
  const [r1, r2] = children.map((c) => String(c.id))
  expect.assert(r1 && r2)
  yield* writeScript(at("hold.json"), { asker: { responses: [hold("remote"), { text: "released" }] } })
  yield* writeScript(at("quick.json"), {
    lead: { responses: [{ text: "quick" }] },
    asker: { responses: [{ text: "quick" }] },
  })
  const send = (thread: string, script: string) =>
    spindle(gate, ["send", thread, "-m", "next", ...flags, "--db", db, "--script", at(script)])
  const remote = yield* send(r2, "hold.json")
  yield* until("remote child to enter its tool", exists(at("tool-entered-remote")))
  return { ...scope, send, remote, id, r1, r2 }
})
scenario("decision 5 send to the lead waits for a child running in a second process after the lead has settled", () =>
  Effect.gen(function* () {
    const { at, db, id, r2, send, remote } = yield* siblings
    const lead = yield* send(id, "quick.json")
    const exit = yield* Effect.forkScoped(lead.exit)
    try {
      yield* until(
        "lead's new flow to settle",
        Effect.map(
          query(
            db,
            "SELECT run_state FROM threads WHERE id=? AND EXISTS (SELECT 1 FROM messages WHERE thread_id=? AND content='quick')",
            [id, id],
          ),
          (rows) => rows[0]?.run_state === "idle",
        ),
      )
      // Let several control polls observe the other holder while the addressed thread is idle.
      yield* Effect.sleep("750 millis")
      expect(exit.pollUnsafe()).toBeUndefined()
      expect(yield* query(db, "SELECT run_state FROM threads WHERE id=?", [r2])).toEqual([{ run_state: "running" }])
    } finally {
      yield* touch(at("release-remote"))
    }
    expect(yield* lead.exit).toBe(0)
    expect(yield* remote.exit).toBe(0)
  }),
)
scenario("decision 5 send to one child returns while its remotely held sibling still runs", () =>
  Effect.gen(function* () {
    const { at, db, r1, r2, send, remote } = yield* siblings
    try {
      const quick = yield* send(r1, "quick.json")
      expect(yield* quick.exit).toBe(0)
      expect(yield* query(db, "SELECT run_state FROM threads WHERE id=?", [r2])).toEqual([{ run_state: "running" }])
    } finally {
      yield* touch(at("release-remote"))
    }
    expect(yield* remote.exit).toBe(0)
  }),
)
for (const interrupts of [1, 2, 3]) {
  scenario(
    `decision 5 ${interrupts} Ctrl-C ${["", "stops each child after its current operation", "aborts every live child", "ends chat after aborting the tree"][interrupts]}`,
    () =>
      Effect.gen(function* () {
        const { gate, at, db } = yield* setup
        yield* writeScript(at("hold.json"), {
          lead: {
            responses: [
              { toolCalls: [create("asker", "one"), create("researcher", "two")] },
              { text: "lead finished" },
            ],
          },
          asker: { responses: [hold("one")] },
          researcher: { responses: [hold("two")] },
        })
        const session = yield* chat(gate, ["lead", ...flags, "--db", db, "--script", at("hold.json")], {
          view: "merged",
        })
        yield* prompt(session, 1)
        yield* session.type("go\n")
        const entered = Effect.all([exists(at("tool-entered-one")), exists(at("tool-entered-two"))], { concurrency: 2 })
        yield* until(
          "both child tools or the next chat prompt",
          Effect.gen(function* () {
            return (
              (yield* entered).every(Boolean) ||
              session
                .out()
                .split("\n")
                .filter((l) => l.startsWith("> ")).length >= 2
            )
          }),
        )
        expect(yield* entered).toStrictEqual([true, true])
        if (interrupts === 1) {
          yield* query(
            db,
            `INSERT INTO queue(thread_id,kind,payload,queued_at,wake) SELECT id,'message','{"role":"user","content":"queued for next command"}',0,1 FROM threads WHERE agent_id='asker'`,
          )
        }
        yield* session.signal("SIGINT")
        yield* until(
          "stop acknowledgement",
          Effect.sync(() => /stopping.*current operation/iu.test(session.out())),
        )
        if (interrupts >= 2) {
          yield* session.signal("SIGINT")
          for (const name of ["one", "two"]) {
            yield* until(`abort ${name}`, exists(at(`tool-aborted-${name}`)))
          }
        } else {
          expect(yield* query(db, "SELECT run_state FROM threads WHERE parent_id IS NOT NULL")).toEqual([
            { run_state: "running" },
            { run_state: "running" },
          ])
          for (const name of ["one", "two"]) {
            yield* touch(at(`release-${name}`))
          }
        }
        yield* prompt(session, 2)
        if (interrupts === 3) {
          yield* session.signal("SIGINT")
        } else {
          yield* session.end
        }
        expect(yield* session.exit).toBe(0)
        expect(yield* query(db, "SELECT id FROM threads WHERE run_state='running'")).toStrictEqual([])
        expect(yield* query(db, "SELECT run_reason FROM threads WHERE parent_id IS NOT NULL")).toEqual(
          Array.from({ length: 2 }, () => ({ run_reason: "aborted_by_user" })),
        )
        if (interrupts === 1) {
          expect(session.out()).toMatch(/queued work remains on 1 thread/u)
          expect(yield* query(db, "SELECT wake FROM queue WHERE disposition='pending'")).toEqual([{ wake: 1 }])
        }
      }),
  )
}
scenario("decision 5 chat prints the child's labeled reply before the next prompt", () =>
  Effect.gen(function* () {
    const { gate } = yield* setup
    const session = yield* chat(gate, ["lead", ...flags, "--script", `${dir}/scripts/01-spawn.json`], {
      view: "merged",
    })
    yield* prompt(session, 1)
    yield* session.type("go\n")
    yield* prompt(session, 2)
    expect(session.out()).toMatch(/\[r1\].*Tidal reply\.[\s\S]*\n> $/u)
    yield* session.end
    expect(yield* session.exit).toBe(0)
  }),
)
scenario("decision 5 run keeps one Ctrl-C count across delivery and the quiet wait", () =>
  Effect.gen(function* () {
    const { gate, at, db } = yield* setup
    yield* writeScript(at("presses.json"), {
      lead: { responses: [{ toolCalls: [create("asker", "one"), call("hold", { name: "lead", watch: true })] }] },
      asker: { responses: [hold("one")] },
    })
    const run = yield* spindle(gate, ["run", "lead", "-m", "go", ...flags, "--db", db, "--script", at("presses.json")])
    const output = () => run.err.join("\n")
    try {
      for (const name of ["one", "lead"]) {
        yield* until(`${name} to enter its hold`, exists(at(`tool-entered-${name}`)))
      }
      yield* run.signal("SIGINT")
      yield* until(
        "stop acknowledgement",
        Effect.sync(() => /stopping thread/u.test(output())),
      )
      yield* touch(at("release-lead"))
      yield* until(
        "the lead to settle",
        Effect.map(query(db, "SELECT run_state FROM threads WHERE parent_id IS NULL"), (rows) =>
          rows.every((row) => row.run_state !== "running"),
        ),
      )
      yield* run.signal("SIGINT")
      yield* until("the child to see the abort", exists(at("tool-aborted-one")))
    } finally {
      yield* touch(at("release-one"))
    }
    expect(yield* run.exit, run.err.join("\n")).toBe(0)
    expect(output().match(/stopping thread/gu)).toHaveLength(1)
    expect(output()).toMatch(/aborting thread/u)
    expect(yield* query(db, "SELECT run_reason FROM threads WHERE parent_id IS NOT NULL")).toEqual([
      { run_reason: "aborted_by_user" },
    ])
  }),
)
scenario("decision 5 chat prints a child's handler reply that run prints", () =>
  Effect.gen(function* () {
    const { gate, at } = yield* setup
    yield* writeScript(at("echo.json"), {
      lead: {
        responses: [
          { toolCalls: [call("subagent_create", { agent: "echo", name: "e1", arguments: {} })] },
          { text: "Lead settled." },
        ],
        repeat: true,
      },
      asker: { responses: [{ text: "Asker reply." }], repeat: true },
    })
    const handlerReply = /\[e1\] Echo handler reply\./u
    const run = yield* spindle(gate, ["run", "echo_lead", "-m", "go", ...flags, "--script", at("echo.json")])
    expect(yield* run.exit, run.err.join("\n")).toBe(0)
    expect(run.out.join("\n")).toMatch(handlerReply)
    const session = yield* chat(gate, ["echo_lead", ...flags, "--script", at("echo.json")], { view: "merged" })
    yield* prompt(session, 1)
    yield* session.type("go\n")
    yield* prompt(session, 2)
    expect(session.out()).toMatch(/\[e1\] Asker reply\./u)
    expect(session.out()).toMatch(handlerReply)
    yield* session.end
    expect(yield* session.exit).toBe(0)
  }),
)

scenario("decision 6 a delivery after the lead's last drain takes another model step in the addressed send flow", () =>
  Effect.gen(function* () {
    const { gate, db, at } = yield* setup
    const fs = yield* FileSystem.FileSystem
    const seed = yield* spindle(gate, [
      "run",
      "lead",
      "-m",
      "seed",
      ...flags,
      "--db",
      db,
      "--script",
      `${dir}/scripts/09-takeover.json`,
    ])
    expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
    const id = yield* threadIn(seed)
    // Preserve the fixture's keyed lead list, including its repeat policy.
    const script = JSON.parse(yield* fs.readFileString(`${dir}/scripts/01-spawn.json`))
    script.byModel.researcher = { responses: [hold("child"), { toolCalls: [call("end_session", {})] }] }
    yield* fs.writeFileString(at("race.json"), JSON.stringify(script))
    yield* touch(at("hold-final-response"))
    const send = yield* spindle(gate, ["send", id, "-m", "race", ...flags, "--db", db, "--script", at("race.json")])
    try {
      for (const name of ["child", "final-response"]) {
        yield* until(name, exists(at(`tool-entered-${name}`)))
      }
      yield* touch(at("release-child"))
      yield* until(
        "child to settle",
        Effect.map(query(db, "SELECT run_reason FROM threads WHERE parent_id=?", [id]), (r) =>
          r.some((c) => c.run_reason === "state_stop_session"),
        ),
      )
      expect(yield* query(db, "SELECT wake FROM queue WHERE thread_id=?", [id])).toEqual([{ wake: 1 }])
    } finally {
      yield* touch(at("release-child"))
      yield* touch(at("release-final-response"))
    }
    expect(yield* send.exit, send.err.join("\n")).toBe(0)
    const [addressed] = yield* query(db, "SELECT flow_id FROM messages WHERE thread_id=? AND content='race'", [id])
    expect(addressed?.flow_id).toStrictEqual(expect.any(String))
    const replies = yield* query(
      db,
      "SELECT content FROM messages WHERE thread_id=? AND flow_id=? AND role='assistant' AND content IS NOT NULL ORDER BY seq",
      [id, addressed?.flow_id],
    )
    expect(replies.map((r) => r.content)).toStrictEqual(["Lead settled.", "Lead settled."])
  }),
)
scenario(
  "decision 6 sending finish to an idle child in a new process prints and settles its parent's turn before exit",
  () =>
    Effect.gen(function* () {
      const { gate, at, db } = yield* setup
      const seed = yield* spindle(gate, [
        "run",
        "lead",
        "-m",
        "seed",
        ...flags,
        "--db",
        db,
        "--script",
        `${dir}/scripts/m3b2-08-wake-parent.json`,
      ])
      expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
      const parent = yield* threadIn(seed)
      const [child] = yield* query(db, "SELECT id FROM threads WHERE parent_id=?", [parent])
      expect(child?.id).toStrictEqual(expect.any(String))
      yield* writeScript(at("finish.json"), {
        finisher: { responses: [{ toolCalls: [call("finish", { result: "done" })] }] },
        lead: { responses: [{ text: "Parent received done." }] },
      })
      const send = yield* spindle(gate, [
        "send",
        String(child?.id),
        "-m",
        "finish",
        ...flags,
        "--db",
        db,
        "--script",
        at("finish.json"),
      ])
      expect(yield* send.exit, send.err.join("\n")).toBe(0)
      expect(send.out.join("\n")).toContain("Parent received done.")
      expect(yield* query(db, "SELECT run_state FROM threads WHERE id=?", [parent])).toEqual([{ run_state: "idle" }])
      expect(yield* query(db, "SELECT seq FROM queue WHERE thread_id=?", [parent])).toStrictEqual([])
      expect(
        yield* query(db, "SELECT subagent_id FROM messages WHERE thread_id=? AND subagent_id=?", [parent, child?.id]),
      ).toEqual([{ subagent_id: child?.id }])
    }),
)
