import { expect, it } from "@effect/vitest"
import { Effect, FileSystem, type Layer, type Scope } from "effect"
import { PlatformLive } from "#platform"
import {
  chat,
  conformanceModules,
  fixture,
  type Session,
  screen,
  shell,
  spindleWith,
} from "#runtime/test/cli/chat-process.ts"
import { exists, query, setupWithPrefix, touch, until } from "#runtime/test/cli/processes.ts"

const dir = fixture("subagents")
const terminal = new URL("./terminal.py", import.meta.url).pathname
const scenario = (
  name: string,
  body: () => Effect.Effect<void, unknown, Layer.Success<typeof PlatformLive> | Scope.Scope>,
) => it.live(name, () => body().pipe(Effect.timeout("40 seconds"), Effect.scoped, Effect.provide(PlatformLive)), 45000)

const create = (agent: string) => ({
  toolCalls: [{ name: "subagent_create", arguments: { agent, name: agent, arguments: { topic: "question" } } }],
})
const finish = (result: string) => ({ toolCalls: [{ name: "finish", arguments: { result } }] })
const write = (path: string, byModel: Record<string, ReadonlyArray<unknown>>) =>
  FileSystem.FileSystem.use((fs) =>
    fs.writeFileString(
      path,
      JSON.stringify({
        responses: [{ text: "root settled" }],
        repeat: true,
        byModel: Object.fromEntries(Object.entries(byModel).map(([model, responses]) => [model, { responses }])),
      }),
    ),
  )
const setup = (agents: string[], models: Record<string, ReadonlyArray<unknown>> = {}) =>
  Effect.gen(function* () {
    const files = yield* setupWithPrefix("spindle-human-")
    const script = files.at("initial.json")
    yield* write(script, {
      lead: [...agents.map(create), { text: "root settled" }, { text: "next root reply" }],
      ...models,
    })
    return {
      ...files,
      script,
      args: (db: string) => ["run", "lead", "-m", "go", "--dir", dir, "--db", db, "--script", script],
    }
  })
const output = (s: Session) => screen(`${s.out()}\n${s.err()}`)
const settledRoot = "root settled"
const uid = "[0-9a-f-]{36}"
const instruction = (id: string, rel: string, db: string) =>
  `child ${id} (${rel}) awaits a human. Answer with: spindle send --db ${db} ${id} -m '<answer>'`
const memoryAbortLine = (id: string) =>
  `child ${id} awaits a human, and an in-memory thread cannot be answered from another process. Run with --db <file>.`
const promptFor = (rel: string) => new RegExp(`child (${uid}) \\(${rel}\\) awaits a human:`)
const terminalRun = (gate: string, args: string[], env: Record<string, string> = {}) =>
  shell(gate, 'exec python3 "$SPINDLE_TEST_TERMINAL" "$@"', args, { SPINDLE_TEST_TERMINAL: terminal, ...env })
const shown = (s: Session, pattern: RegExp, early = settledRoot) =>
  Effect.gen(function* () {
    const exit = yield* Effect.forkScoped(s.exit)
    yield* until(
      pattern.source,
      Effect.sync(() => pattern.test(output(s)) || output(s).includes(early) || !!exit.pollUnsafe()),
    )
    const found = output(s).match(pattern)
    expect.assert(found, `Expected ${pattern}, command showed:\n${output(s)}`)
    return found[1] ?? found[0]
  })
// A copy of the fixture project whose named files are replaced, for agents and hooks that only one scenario needs.
const project = (s: { readonly at: (name: string) => string }, files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = s.at("subagents")
    yield* fs.copy(dir, root)
    yield* fs.symlink(conformanceModules, s.at("node_modules"))
    yield* fs.symlink(fixture("queue"), s.at("queue"))
    for (const [file, text] of Object.entries(files)) yield* fs.writeFileString(`${root}/agents/${file}`, text)
    return root
  })
// An approver whose answer makes it wait on a blocking clerk, which awaits a human in turn.
const nestedApprover = `export default {name:"approver",
  sideA:{prompt:"approver",stopOnResponse:true,sessionStop:{name:"finish",messageProperty:"result"},
    subagents:[{agent:"clerk",blocking:true}]},sideB:{human:true}}`
const answers = (db: string, id: string) =>
  query(db, "SELECT role,content FROM messages WHERE thread_id=? ORDER BY seq", [id])
const storedResult = (db: string, result: string) =>
  query(db, "SELECT tool_status,content FROM messages WHERE name='subagent_create' AND role='tool' AND content=?", [
    result,
  ])

for (const file of [true, false]) {
  scenario(
    `a quiet nonblocking child prints its one ${file ? "file-backed send instruction" : "in-memory ending line"} and exits zero`,
    () =>
      Effect.gen(function* () {
        const s = yield* setup(["asker"], { asker: [{ text: "Approve?" }] })
        const db = file ? s.db : ":memory:"
        const run = yield* spindleWith(s.gate, s.args(db))
        expect(yield* run.exit, output(run)).toBe(0)
        const lines = output(run)
          .split("\n")
          .filter((l) => l.includes("awaits a human"))
          .map((l) => l.replace(/^spindle: /, ""))
        const [child] = file ? yield* query(db, "SELECT id,session_due FROM threads WHERE parent_id IS NOT NULL") : []
        const id = file ? String(child?.id) : lines[0]?.match(new RegExp(uid))?.[0]
        expect(lines).toEqual([
          file
            ? instruction(String(id), "asker", db)
            : `child ${id} awaits a human. The in-memory thread ends with this command.`,
        ])
        if (file) expect(child?.session_due).toBe("b")
      }),
  )
}
scenario("an in-memory command aborts a blocking human wait with the exact diagnostic and exits one", () =>
  Effect.gen(function* () {
    const s = yield* setup(["approver"], { approver: [{ text: "Approve?" }] })
    const run = yield* spindleWith(s.gate, s.args(":memory:"))
    expect(yield* run.exit, output(run)).toBe(1)
    expect(output(run)).toMatch(
      new RegExp(
        `(?:^|\\n)(?:spindle: )?child ${uid} awaits a human, and an in-memory thread cannot be answered from another process\\. Run with --db <file>\\.(?:\\n|$)`,
      ),
    )
  }),
)

scenario("a file-backed blocking run prints once and receives a child answer committed by a second process", () =>
  Effect.gen(function* () {
    const s = yield* setup(["approver"], { approver: [{ text: "Approve?" }] })
    const run = yield* spindleWith(s.gate, s.args(s.db))
    const id = yield* shown(
      run,
      new RegExp(`child (${uid}) \\(approver\\) awaits a human\\. Answer with: [^\\n]+ '<answer>'`),
    )
    const line = instruction(id, "approver", s.db)
    expect(output(run)).toContain(line)
    expect(yield* query(s.db, "SELECT run_state FROM threads WHERE parent_id IS NULL")).toEqual([
      { run_state: "running" },
    ])
    expect(yield* query(s.db, "SELECT session_due FROM threads WHERE id=?", [id])).toEqual([{ session_due: "b" }])
    const response = s.at("answer.json")
    yield* write(response, { approver: [finish("accepted")] })
    const other = yield* spindleWith(s.gate, [
      "send",
      id,
      "-m",
      "approve",
      "--db",
      s.db,
      "--dir",
      dir,
      "--script",
      response,
    ])
    expect(yield* other.exit, output(other)).toBe(0)
    expect(yield* run.exit, output(run)).toBe(0)
    expect(output(run).split(line)).toHaveLength(2)
    expect(output(other)).not.toContain(`child ${id} (approver) awaits a human`)
    expect(yield* answers(s.db, id)).toContainEqual({ role: "user", content: "approve" })
    expect(yield* storedResult(s.db, "accepted")).toHaveLength(1)
  }),
)

scenario("the terminal answers successive children in side A and side B perspectives before parent settlement", () =>
  Effect.gen(function* () {
    const s = yield* setup(["signer", "clerk"], { signer: [finish("signed")] })
    const run = yield* terminalRun(s.gate, s.args(s.db))
    for (const [rel, due, role, answer, result] of [
      ["signer", "a", "assistant", "signature", "signed"],
      ["clerk", "b", "user", "approval", "approval"],
    ] as const) {
      const id = yield* shown(run, promptFor(rel))
      expect(yield* query(s.db, "SELECT session_due FROM threads WHERE id=?", [id])).toEqual([{ session_due: due }])
      expect(yield* query(s.db, "SELECT run_state FROM threads WHERE parent_id IS NULL")).toEqual([
        { run_state: "running" },
      ])
      if (rel === "clerk") expect(yield* storedResult(s.db, "signed")).toHaveLength(1)
      yield* run.type(`${answer}\n`)
      yield* until(
        "the child's session result",
        Effect.map(storedResult(s.db, result), (rows) => rows.length === 1),
      )
      expect(yield* answers(s.db, id)).toContainEqual({ role, content: answer })
    }
    expect(yield* run.exit, output(run)).toBe(0)
    expect(output(run)).toContain(settledRoot)
  }),
)

scenario("a stale typed answer refreshes the same child's prompt after a remote answer advances its position", () =>
  Effect.gen(function* () {
    const s = yield* setup(["approver"], { approver: [{ text: "First question?" }, finish("confirmed")] })
    const run = yield* terminalRun(s.gate, s.args(s.db))
    const id = yield* shown(run, promptFor("approver"))
    const before = yield* query(s.db, "SELECT session_id,session_due FROM threads WHERE id=?", [id])
    yield* run.type("outdated approval")
    const script = s.at("other.json")
    yield* write(script, { approver: [{ text: "Second question?" }] })
    const other = yield* spindleWith(s.gate, [
      "send",
      id,
      "-m",
      "remote answer",
      "--db",
      s.db,
      "--dir",
      dir,
      "--script",
      script,
    ])
    expect(yield* other.exit, output(other)).toBe(0)
    expect(yield* query(s.db, "SELECT session_id,session_due FROM threads WHERE id=?", [id])).toEqual(before)
    yield* run.type("\n")
    const line = `child ${id} (approver) awaits a human:`
    yield* until(
      "a refreshed prompt or root settlement",
      Effect.sync(() => output(run).split(line).length >= 3 || output(run).includes(settledRoot)),
    )
    expect(output(run).split(line).length).toBeGreaterThanOrEqual(3)
    expect(yield* answers(s.db, id)).not.toContainEqual({ role: "user", content: "outdated approval" })
    yield* run.type("current approval\n")
    expect(yield* run.exit, output(run)).toBe(0)
    expect(yield* answers(s.db, id)).toContainEqual({ role: "user", content: "current approval" })
  }),
)

scenario("chat serves child output and returns stdin to the root after its blocking human prompt", () =>
  Effect.gen(function* () {
    const s = yield* setup(["clerk"])
    const session = yield* chat(s.gate, ["lead", "--dir", dir, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    yield* shown(session, /(?:^|\n)> /)
    yield* session.type("go\n")
    const id = yield* shown(session, promptFor("clerk"))
    expect(output(session)).toContain("Approve?")
    yield* session.type("child answer\n")
    yield* shown(session, /root settled/, "spindle: resume")
    yield* session.type("second root input\n")
    yield* shown(session, /next root reply/, "spindle: resume")
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
    expect(yield* answers(s.db, id)).toContainEqual({ role: "user", content: "child answer" })
    const root = yield* query(
      s.db,
      "SELECT content FROM messages WHERE thread_id IN (SELECT id FROM threads WHERE parent_id IS NULL) AND role='user' AND silent=0 ORDER BY seq",
    )
    expect(root).toEqual([{ content: "go" }, { content: "second root input" }])
  }),
)

scenario("Ctrl-C requests graceful stop, aborts a waited-on run, then exits chat at its prompt", () =>
  Effect.gen(function* () {
    const hold = { toolCalls: [{ name: "hold", arguments: { name: "review", watch: true } }] }
    const s = yield* setup(["reviewer"], { reviewer: [hold, finish("unused")] })
    const session = yield* chat(s.gate, ["lead", "--dir", dir, "--script", s.script, "--db", s.db], { view: "merged" })
    yield* shown(session, /(?:^|\n)> /)
    yield* session.type("go\n")
    try {
      yield* until(
        "held review or parent return",
        Effect.map(exists(s.at("tool-entered-review")), (seen) => seen || output(session).includes(settledRoot)),
      )
      expect(yield* exists(s.at("tool-entered-review")), output(session)).toBe(true)
      yield* session.signal("SIGINT")
      yield* shown(session, /stopping.*current operation/i)
      expect(yield* query(s.db, "SELECT run_state FROM threads ORDER BY rowid")).toEqual([
        { run_state: "running" },
        { run_state: "running" },
      ])
      yield* session.signal("SIGINT")
      yield* shown(session, /aborting/i)
      yield* until("aborted review", exists(s.at("tool-aborted-review")))
      yield* until(
        "chat to return to its prompt",
        Effect.sync(() => session.out().endsWith("> ")),
      )
      // The child settles when its tool callback returns, which can be after chat's prompt returns.
      const child = query(s.db, "SELECT run_state,run_reason FROM threads WHERE parent_id IS NOT NULL")
      yield* until(
        "the aborted child to settle",
        Effect.map(child, (rows) => rows[0]?.run_state === "idle"),
      )
      expect(yield* child).toEqual([{ run_state: "idle", run_reason: "aborted_by_user" }])
      expect(yield* query(s.db, "SELECT wait_id FROM subagent_waits")).toEqual([])
      yield* session.signal("SIGINT")
      expect(yield* session.exit, output(session)).toBe(0)
    } finally {
      yield* touch(s.at("release-review"))
    }
  }),
)

scenario("a creation hook's local wait prompts for its parked grandchild before the root's first send", () =>
  Effect.gen(function* () {
    const s = yield* setup([]),
      fs = yield* FileSystem.FileSystem
    const project = s.at("subagents")
    yield* fs.copy(dir, project)
    yield* fs.symlink(conformanceModules, s.at("node_modules"))
    yield* fs.symlink(fixture("queue"), s.at("queue"))
    yield* fs.writeFileString(
      `${project}/agents/agents/bootstrap.ts`,
      `export default {
      name:"bootstrap",sideA:{prompt:"lead",subagents:[{agent:"planner",blocking:true}]},
      sideB:{human:true},hooks:["start_planner"]}`,
    )
    yield* fs.writeFileString(
      `${project}/agents/hooks/start_planner.ts`,
      `export default {id:"start_planner",hook:"after_thread_created",
      execute:async state=>{const r=await state.invokeTool("subagent_create",{agent:"planner",name:"plan"});await state.setValue("plan",r)}}`,
    )
    yield* fs.writeFileString(
      `${project}/agents/agents/planner.ts`,
      `export default {name:"planner",
      sideA:{handler:"plan",subagents:[{agent:"clerk",as:"researcher"}]},sideB:{human:true}}`,
    )
    const run = yield* terminalRun(s.gate, [
      "run",
      "bootstrap",
      "-m",
      "first send",
      "--dir",
      project,
      "--script",
      s.script,
      "--db",
      s.db,
    ])
    const id = yield* shown(run, promptFor("researcher"))
    expect(
      yield* query(
        s.db,
        "SELECT content FROM messages WHERE thread_id IN (SELECT id FROM threads WHERE agent_id='bootstrap') AND role='user' AND silent=0",
      ),
    ).toEqual([])
    expect(
      yield* query(s.db, "SELECT session_id,session_due,run_state FROM threads WHERE agent_id='planner'"),
    ).toMatchObject([{ session_id: expect.any(String), session_due: null, run_state: "idle" }])
    yield* run.type("grandchild approval\n")
    expect(yield* run.exit, output(run)).toBe(0)
    expect(yield* answers(s.db, id)).toContainEqual({ role: "user", content: "grandchild approval" })
    const [plan] = yield* query(s.db, "SELECT value FROM kv WHERE key='plan'")
    expect(JSON.parse(String(plan?.value))).toMatchObject({
      status: "success",
      result: expect.stringContaining("grandchild approval"),
    })
  }),
)

for (const command of ["run", "chat"] as const) {
  scenario(`${command} prompts for a second approval that answering the first one starts`, () =>
    Effect.gen(function* () {
      const s = yield* setup(["approver"], { approver: [{ text: "Approve?" }, create("clerk"), finish("nested done")] })
      const root = yield* project(s, { "agents/approver.ts": nestedApprover })
      const flags = ["--dir", root, "--script", s.script, "--db", s.db]
      const session =
        command === "run"
          ? yield* terminalRun(s.gate, ["run", "lead", "-m", "go", ...flags])
          : yield* chat(s.gate, ["lead", ...flags], { view: "terminal" })
      if (command === "chat") {
        yield* shown(session, /(?:^|\n)> /)
        yield* session.type("go\n")
      }
      yield* shown(session, promptFor("approver"))
      yield* session.type("approve first\n")
      const clerk = yield* shown(session, promptFor("clerk"))
      yield* session.type("clerk answer\n")
      yield* until(
        "the approver's session result",
        Effect.map(storedResult(s.db, "nested done"), (rows) => rows.length === 1),
      )
      expect(yield* answers(s.db, clerk)).toContainEqual({ role: "user", content: "clerk answer" })
      if (command === "chat") {
        yield* shown(session, /root settled/, "spindle: resume")
        yield* session.type("\x04")
      }
      expect(yield* session.exit, output(session)).toBe(0)
      expect(yield* query(s.db, "SELECT wait_id FROM subagent_waits")).toEqual([])
    }),
  )
}

for (const file of [true, false]) {
  scenario(
    `end of input at a held child's prompt follows the ${file ? "file-backed" : "in-memory"} non-terminal rule`,
    () =>
      Effect.gen(function* () {
        const s = yield* setup(["approver"], { approver: [{ text: "Approve?" }, finish("accepted")] })
        const db = file ? s.db : ":memory:"
        const run = yield* terminalRun(s.gate, s.args(db))
        const id = yield* shown(run, promptFor("approver"))
        yield* run.type("\x04")
        if (!file) {
          expect(yield* run.exit, output(run)).toBe(1)
          expect(output(run).split(memoryAbortLine(id))).toHaveLength(2)
        } else {
          const line = instruction(id, "approver", db)
          yield* until(
            "the send instruction",
            Effect.sync(() => output(run).includes(line)),
          )
          const response = s.at("answer.json")
          yield* write(response, { approver: [finish("accepted")] })
          const other = yield* spindleWith(s.gate, [
            "send",
            id,
            "-m",
            "yes",
            "--db",
            db,
            "--dir",
            dir,
            "--script",
            response,
          ])
          expect(yield* other.exit, output(other)).toBe(0)
          expect(yield* run.exit, output(run)).toBe(0)
          expect(output(run).split(line)).toHaveLength(2)
          expect(yield* storedResult(db, "accepted")).toHaveLength(1)
        }
        expect(output(run).split(`child ${id} (approver) awaits a human:`)).toHaveLength(2)
      }),
  )
}

for (const file of [true, false]) {
  scenario(`piped ${file ? "file-backed" : "in-memory"} chat never reads a child's answer from its input`, () =>
    Effect.gen(function* () {
      const s = yield* setup(["clerk"])
      const flags = ["lead", "--dir", dir, "--script", s.script, ...(file ? ["--db", s.db] : [])]
      const session = yield* chat(s.gate, flags)
      yield* session.type("go\nnext-root-line\n")
      yield* session.end
      if (!file) {
        expect(yield* session.exit, output(session)).toBe(1)
        expect(output(session)).toMatch(new RegExp(memoryAbortLine(uid).replaceAll(/[.()]/g, "\\$&")))
        expect(output(session)).not.toContain("next root reply")
        return
      }
      const id = yield* shown(
        session,
        new RegExp(`child (${uid}) \\(clerk\\) awaits a human\\. Answer with: [^\\n]+ '<answer>'`),
      )
      const other = yield* spindleWith(s.gate, ["send", id, "-m", "approved", "--db", s.db, "--dir", dir])
      expect(yield* other.exit, output(other)).toBe(0)
      expect(yield* session.exit, output(session)).toBe(0)
      expect(output(session).split(instruction(id, "clerk", s.db))).toHaveLength(2)
      expect(output(session)).toContain("next root reply")
      expect(yield* answers(s.db, id)).not.toContainEqual(expect.objectContaining({ content: "next-root-line" }))
      const recipients = yield* query(
        s.db,
        "SELECT t.agent_id FROM messages m JOIN threads t ON t.id=m.thread_id WHERE m.content='next-root-line'",
      )
      expect(recipients).toEqual([{ agent_id: "lead" }])
    }),
  )
}

scenario("chat asks for a quiet nonblocking child before the next root input", () =>
  Effect.gen(function* () {
    const end = { toolCalls: [{ name: "end_session", arguments: {} }] }
    const s = yield* setup(["asker"], { asker: [{ text: "Approve deployment?" }, end, { text: "closed" }] })
    const session = yield* chat(s.gate, ["lead", "--dir", dir, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    yield* shown(session, /(?:^|\n)> /)
    yield* session.type("go\n")
    const id = yield* shown(session, promptFor("asker"), "spindle: resume")
    yield* session.type("approval-for-child\n")
    yield* until(
      "the root prompt after the child's answer",
      Effect.sync(() => output(session).split(/(?:^|\n)> /).length >= 3),
    )
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
    const recipients = yield* query(
      s.db,
      "SELECT t.id FROM messages m JOIN threads t ON t.id=m.thread_id WHERE m.content='approval-for-child'",
    )
    expect(recipients).toEqual([{ id }])
  }),
)

// A root whose creation hook waits on a blocking clerk, so the command has to answer before the thread exists.
const bootstrap = {
  "agents/bootstrap.ts": `export default {name:"bootstrap",
    sideA:{prompt:"lead",subagents:[{agent:"clerk",blocking:true}]},sideB:{human:true},hooks:["start_clerk"]}`,
  "hooks/start_clerk.ts": `export default {id:"start_clerk",hook:"after_thread_created",
    execute:async state=>{await state.setValue("plan",await state.invokeTool("subagent_create",{agent:"clerk",name:"plan"}))}}`,
}
const planned = (db: string) =>
  Effect.map(query(db, "SELECT value FROM kv WHERE key='plan'"), ([row]) => JSON.parse(String(row?.value ?? "null")))

scenario("chat prompts for a creation hook's wait before its first root prompt", () =>
  Effect.gen(function* () {
    const s = yield* setup([])
    const root = yield* project(s, bootstrap)
    const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    const id = yield* shown(session, promptFor("clerk"), "> ")
    yield* session.type("creation answer\n")
    yield* shown(session, /(?:^|\n)> /)
    expect(yield* planned(s.db)).toMatchObject({ status: "success", result: "creation answer" })
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
    expect(yield* answers(s.db, id)).toContainEqual({ role: "user", content: "creation answer" })
  }),
)

scenario("the first Ctrl-C during a creation hook's wait stops spindle run gracefully", () =>
  Effect.gen(function* () {
    const s = yield* setup([])
    const root = yield* project(s, bootstrap)
    const run = yield* terminalRun(s.gate, [
      "run",
      "bootstrap",
      "-m",
      "first send",
      "--dir",
      root,
      "--script",
      s.script,
      "--db",
      s.db,
    ])
    yield* shown(run, promptFor("clerk"))
    yield* run.type("\x03")
    yield* shown(run, /stopping .*after its current operation/)
    expect(yield* query(s.db, "SELECT run_reason FROM threads WHERE agent_id='bootstrap'")).toEqual([
      { run_reason: null },
    ])
    yield* run.type("creation answer\n")
    expect(yield* run.exit, output(run)).toBe(0)
    expect(yield* planned(s.db)).toMatchObject({ status: "success", result: "creation answer" })
    const sent = yield* query(
      s.db,
      "SELECT content FROM messages WHERE thread_id IN (SELECT id FROM threads WHERE agent_id='bootstrap') AND content='first send'",
    )
    expect(sent).toEqual([])
    expect(output(run)).toMatch(/the message was not sent/)
  }),
)

// Recheck blocker 2: a creation hook's blocking approver whose argument validation holds until the test allows it, so a
// Ctrl-C lands while the call is in flight and before its wait exists.
const gatedBootstrap = {
  "agents/bootstrap.ts": `export default {name:"bootstrap",
    sideA:{prompt:"lead",subagents:[{agent:"approver",blocking:true}]},sideB:{human:true},hooks:["start_approver"]}`,
  "hooks/start_approver.ts": `export default {id:"start_approver",hook:"after_thread_created",
    execute:async state=>{await state.setValue("plan",await state.invokeTool("subagent_create",{agent:"approver",name:"plan"}))}}`,
  "prompts/approver.ts": `import { existsSync, writeFileSync } from "node:fs"
    import { z } from "zod"
    const gate = async () => {
      writeFileSync(process.env.SPINDLE_TEST_VALIDATING, "")
      while (!existsSync(process.env.SPINDLE_TEST_ALLOW)) await new Promise((resolve) => setTimeout(resolve, 10))
      return true
    }
    export default {name:"approver",model:"approver",toolDescription:"Runs approver",
      prompt:"Answer the incoming message.",tools:["finish"],requiredSchema:z.object({}).refine(gate)}`,
}

for (const command of ["run", "chat"] as const) {
  scenario(`the first Ctrl-C during a creation hook's argument validation still starts its child in ${command}`, () =>
    Effect.gen(function* () {
      const s = yield* setup([], { approver: [{ text: "Approve?" }, finish("finished approval")] })
      const root = yield* project(s, gatedBootstrap)
      const env = { SPINDLE_TEST_VALIDATING: s.at("validating"), SPINDLE_TEST_ALLOW: s.at("allow") }
      const flags = ["--dir", root, "--script", s.script, "--db", s.db]
      const session =
        command === "run"
          ? yield* terminalRun(s.gate, ["run", "bootstrap", "-m", "first send", ...flags, "--hook-timeout", "5"], env)
          : yield* chat(s.gate, ["bootstrap", ...flags], { view: "terminal", env })
      yield* until("argument validation", exists(env.SPINDLE_TEST_VALIDATING))
      yield* session.type("\x03")
      yield* shown(session, /stopping .*after (?:its|the) current operation/)
      yield* touch(env.SPINDLE_TEST_ALLOW)
      yield* shown(session, promptFor("approver"))
      yield* session.type("approved\n")
      if (command === "chat") {
        yield* shown(session, /(?:^|\n)> /)
        yield* session.type("\x04")
      }
      expect(yield* session.exit, output(session)).toBe(0)
      expect(yield* planned(s.db)).toMatchObject({ status: "success", result: "finished approval" })
      expect(yield* query(s.db, "SELECT run_reason FROM threads WHERE agent_id='bootstrap'")).not.toContainEqual({
        run_reason: "fatal_error",
      })
    }),
  )
}

// Recheck blocker 3: end of input at a creation hook's prompt ends chat as it does at an ordinary child's prompt.
for (const file of [true, false]) {
  scenario(`Ctrl-D at a creation hook's prompt ends ${file ? "file-backed" : "in-memory"} chat with zero`, () =>
    Effect.gen(function* () {
      const s = yield* setup([])
      const root = yield* project(s, bootstrap)
      const db = file ? s.db : ":memory:"
      const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", db], {
        view: "terminal",
      })
      yield* shown(session, promptFor("clerk"))
      yield* session.type("\x04")
      expect(yield* session.exit, output(session)).toBe(0)
      expect(output(session)).not.toMatch(/Answer with:|cannot be answered from another process|did not settle/)
      if (file)
        expect(yield* query(db, "SELECT run_reason FROM threads WHERE agent_id='bootstrap'")).not.toContainEqual({
          run_reason: "fatal_error",
        })
    }),
  )
}

// Recheck blocker 4: chat prints the child's question while the thread's creation owns the terminal, as run does.
scenario("chat prints a creation hook child's question before its prompt", () =>
  Effect.gen(function* () {
    const s = yield* setup([])
    const root = yield* project(s, bootstrap)
    const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    yield* shown(session, promptFor("clerk"))
    expect(output(session)).toMatch(/(?:^|\n)\[plan\] Approve\?\n(?:spindle: )?child \S+ \(clerk\) awaits a human:/)
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
  }),
)

// Fix round 3, item 4: chat shows a creation ask's question from the store, which holds a question the local output
// never printed: a human side A's incoming message, and a revision another process made.
const startsChild = (agent: string, extra: string, args: string) => ({
  "agents/bootstrap.ts": `export default {name:"bootstrap",
    sideA:{prompt:"lead",subagents:[{agent:"${agent}",blocking:true${extra}}]},sideB:{human:true},hooks:["start_child"]}`,
  "hooks/start_child.ts": `export default {id:"start_child",hook:"after_thread_created",
    execute:async state=>{await state.setValue("plan",await state.invokeTool("subagent_create",{agent:"${agent}",name:"plan",arguments:${args}}))}}`,
})

scenario("chat shows a creation ask's question to a human on side A before its prompt", () =>
  Effect.gen(function* () {
    const s = yield* setup([], { signer: [finish("signed")] })
    const question = '{question:"Authorize the revised invoice?"}'
    const root = yield* project(s, startsChild("signer", ',initUserMessageProperty:"question"', question))
    const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    yield* shown(session, promptFor("signer"))
    expect(output(session)).toMatch(
      /(?:^|\n)\[plan\] Authorize the revised invoice\?\n(?:spindle: )?child \S+ \(signer\) awaits a human:/,
    )
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
    expect(output(session).split("Authorize the revised invoice?")).toHaveLength(2)
  }),
)

scenario("chat shows the revised question after another process makes a creation ask's answer stale", () =>
  Effect.gen(function* () {
    const s = yield* setup([], { approver: [{ text: "Approve the invoice?" }] })
    const root = yield* project(s, startsChild("approver", "", "{}"))
    const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    const id = yield* shown(session, promptFor("approver"))
    const script = s.at("other.json")
    yield* write(script, { approver: [{ text: "Approve the new warehouse?" }] })
    const flags = ["--db", s.db, "--dir", root, "--script", script]
    const other = yield* spindleWith(s.gate, ["send", id, "-m", "Changed location", ...flags])
    expect(yield* other.exit, output(other)).toBe(0)
    yield* session.type("stale approval\n")
    const line = `child ${id} (approver) awaits a human:`
    yield* until(
      "a refreshed prompt",
      Effect.sync(() => output(session).split(line).length >= 3),
    )
    expect(output(session)).toMatch(
      /stale approval\n(?:\[plan\] )?Approve the new warehouse\?\n(?:spindle: )?child \S+ \(approver\) awaits a human:/,
    )
    expect(output(session).split("Approve the invoice?")).toHaveLength(2)
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
  }),
)

// Fix round 3, item 5: a root reply that creation's printer wrote does not print again on the first transcript flush.
// The hook holds until the reply is stored, so the reply arrives while creation owns the terminal.
const queuesRootNote = {
  "agents/bootstrap.ts": `export default {name:"bootstrap",
    sideA:{prompt:"lead",stopOnResponse:true},sideB:{human:true},hooks:["queue_note"]}`,
  "hooks/queue_note.ts": `import { existsSync } from "node:fs"
    export default {id:"queue_note",hook:"after_thread_created",execute:async state=>{
      await state.queueMessage({role:"user",content:"Read the opening note."})
      while (!existsSync(process.env.SPINDLE_TEST_ALLOW)) await new Promise((resolve) => setTimeout(resolve, 10))
    }}`,
}

scenario("chat prints a root reply stored during its creation once", () =>
  Effect.gen(function* () {
    const reply = "Root model replied once."
    const s = yield* setup([], { lead: [{ text: reply }] })
    const root = yield* project(s, queuesRootNote)
    const env = { SPINDLE_TEST_ALLOW: s.at("allow") }
    const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", s.db], {
      view: "terminal",
      env,
    })
    yield* until(
      "the stored root reply",
      // The database has no tables until the command migrates it.
      Effect.map(
        Effect.orElseSucceed(query(s.db, "SELECT 1 FROM messages WHERE content=?", [reply]), () => []),
        (rows) => rows.length === 1,
      ),
    )
    yield* touch(env.SPINDLE_TEST_ALLOW)
    yield* shown(session, /(?:^|\n)> /, "\0")
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
    expect(output(session)).toContain("[elsewhere] Read the opening note.")
    expect(output(session).split(reply)).toHaveLength(2)
  }),
)

// Recheck 3: chat shows a stored question unless the same content already printed, picks the last visible message
// for it, and redacts it with the child's current secrets.
const revisesQuestion = {
  ...startsChild("approver", "", "{}"),
  "prompts/approver.ts": `export default {name:"approver",model:"approver",toolDescription:"Runs approver",
    prompt:"Answer the incoming message.",tools:["finish"],hooks:["revise"]}`,
  "hooks/revise.ts": `export default {id:"revise",hook:"after_create_message",execute:async(state,m)=>{
    if(m.content==="Approve the invoice?")await state.updateMessage(m.id,{content:"Approve cancelling the invoice?"})}}`,
}

scenario("chat shows a creation ask's question as a hook edited it in place", () =>
  Effect.gen(function* () {
    const s = yield* setup([], { approver: [{ text: "Approve the invoice?" }] })
    const root = yield* project(s, revisesQuestion)
    const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    yield* shown(session, promptFor("approver"))
    expect(output(session)).toMatch(
      /(?:^|\n)\[plan\] Approve cancelling the invoice\?\n(?:spindle: )?child \S+ \(approver\) awaits a human:/,
    )
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
  }),
)

scenario("chat shows a creation ask's question behind a silent note", () =>
  Effect.gen(function* () {
    const s = yield* setup([], { signer: [finish("signed")] })
    const question = '{question:"Authorize the revised invoice?"}'
    const root = yield* project(s, {
      ...startsChild("signer", ',initUserMessageProperty:"question"', question),
      "agents/signer.ts": `export default {name:"signer",hooks:["audit"],sideA:{human:true},
        sideB:{prompt:"signer",stopOnResponse:true,sessionStop:{name:"finish",messageProperty:"result"}}}`,
      "hooks/audit.ts": `export default {id:"audit",hook:"after_create_message",execute:async(state,m)=>{
        if(m.content==="Authorize the revised invoice?")await state.injectMessage({role:"system",silent:true,content:"Audit record."})}}`,
    })
    const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    yield* shown(session, promptFor("signer"))
    expect(output(session)).toMatch(
      /(?:^|\n)\[plan\] Authorize the revised invoice\?\n(?:spindle: )?child \S+ \(signer\) awaits a human:/,
    )
    expect(output(session)).not.toContain("Audit record.")
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
  }),
)

scenario("chat redacts a revised question with a secret another process gave the child", () =>
  Effect.gen(function* () {
    const s = yield* setup([], { approver: [{ text: "Approve the invoice?" }] })
    const root = yield* project(s, {
      ...startsChild("approver", "", "{}"),
      "agents/approver.ts": `export default {name:"approver",hooks:["file_secret"],sideB:{human:true},
        sideA:{prompt:"approver",stopOnResponse:true,sessionStop:{name:"finish",messageProperty:"result"}}}`,
      "hooks/file_secret.ts": `export default {id:"file_secret",hook:"after_create_message",execute:async(state,m)=>{
        if(m.content==="Changed location")await state.setEnv("FILING_SECTION","Example filing section",{type:"secret"})}}`,
    })
    const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    const id = yield* shown(session, promptFor("approver"))
    const script = s.at("other.json")
    yield* write(script, { approver: [{ text: "Approve filing under Example filing section?" }] })
    const other = yield* spindleWith(s.gate, [
      "send",
      id,
      "-m",
      "Changed location",
      "--db",
      s.db,
      "--dir",
      root,
      "--script",
      script,
    ])
    expect(yield* other.exit, output(other)).toBe(0)
    yield* session.type("stale approval\n")
    yield* until(
      "the revised question",
      Effect.sync(() => output(session).includes("Approve filing under")),
    )
    expect(output(session)).not.toContain("Example filing section")
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
  }),
)

scenario("chat prints a root reply that a creation hook corrected after it printed", () =>
  Effect.gen(function* () {
    const s = yield* setup([], { lead: [{ text: "Root model replied once." }] })
    const root = yield* project(s, {
      ...queuesRootNote,
      "hooks/queue_note.ts": `import { existsSync } from "node:fs"
        export default {id:"queue_note",hook:"after_thread_created",execute:async state=>{
          await state.queueMessage({role:"user",content:"Read the opening note."})
          while (!existsSync(process.env.SPINDLE_TEST_ALLOW)) await new Promise((resolve) => setTimeout(resolve, 10))
          const reply = (await state.getMessages()).messages.find((m) => m.content === "Root model replied once.")
          await state.updateMessage(reply.id, {content:"Final root reply: shipment postponed."})
        }}`,
    })
    const env = { SPINDLE_TEST_ALLOW: s.at("allow") }
    const session = yield* chat(s.gate, ["bootstrap", "--dir", root, "--script", s.script, "--db", s.db], {
      view: "terminal",
      env,
    })
    yield* until(
      "the stored root reply",
      Effect.map(
        Effect.orElseSucceed(
          query(s.db, "SELECT 1 FROM messages WHERE content=?", ["Root model replied once."]),
          () => [],
        ),
        (rows) => rows.length === 1,
      ),
    )
    yield* touch(env.SPINDLE_TEST_ALLOW)
    yield* shown(session, /(?:^|\n)> /, "\0")
    yield* session.type("\x04")
    expect(yield* session.exit, output(session)).toBe(0)
    expect(output(session)).toContain("Final root reply: shipment postponed.")
  }),
)
