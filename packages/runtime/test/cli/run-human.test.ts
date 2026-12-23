import { expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import type { Layer, Scope } from "effect"
import { PlatformLive, processAlive } from "#platform"
import { chat, conformanceModules, fixture, screen, shell, spindleWith } from "#runtime/test/cli/chat-process.ts"
import type { Session } from "#runtime/test/cli/chat-process.ts"
import { exists, query, setupWithPrefix, touch, until } from "#runtime/test/cli/processes.ts"

const dir = fixture("subagents")
const terminal = new URL("terminal.py", import.meta.url).pathname
const scenario = (
  name: string,
  body: () => Effect.Effect<void, unknown, Layer.Success<typeof PlatformLive> | Scope.Scope>,
) => it.live(name, () => body().pipe(Effect.timeout("40 seconds"), Effect.scoped, Effect.provide(PlatformLive)), 45_000)

const create = (agent: string) => ({
  toolCalls: [{ name: "subagent_create", arguments: { agent, name: agent, arguments: { topic: "question" } } }],
})
const finish = (result: string) => ({ toolCalls: [{ name: "finish", arguments: { result } }] })
const write = (path: string, byModel: Record<string, readonly unknown[]>) =>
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
const setup = (agents: string[], models: Record<string, readonly unknown[]> = {}) =>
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
const promptFor = (rel: string) => new RegExp(`child (${uid}) \\(${rel}\\) awaits a human:`, "u")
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
    for (const [file, text] of Object.entries(files)) {
      yield* fs.writeFileString(`${root}/agents/${file}`, text)
    }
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
          .map((l) => l.replace(/^spindle: /u, ""))
        const [child] = file ? yield* query(db, "SELECT id,session_due FROM threads WHERE parent_id IS NOT NULL") : []
        const id = file ? String(child?.id) : lines[0]?.match(new RegExp(uid, "u"))?.[0]
        expect(lines).toStrictEqual([
          file
            ? instruction(String(id), "asker", db)
            : `child ${id} awaits a human. The in-memory thread ends with this command.`,
        ])
        if (file) {
          expect(child?.session_due).toBe("b")
        }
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
        "u",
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
      new RegExp(`child (${uid}) \\(approver\\) awaits a human\\. Answer with: [^\\n]+ '<answer>'`, "u"),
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
      if (rel === "clerk") {
        expect(yield* storedResult(s.db, "signed")).toHaveLength(1)
      }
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
    expect(yield* query(s.db, "SELECT session_id,session_due FROM threads WHERE id=?", [id])).toStrictEqual(before)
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

for (const [agent, side] of [
  ["approver", "b"],
  ["signer", "a"],
] as const) {
  scenario(`the prompt shows the question a human on side ${side} answers, and refuses an answer to edited text`, () =>
    Effect.gen(function* () {
      const s = yield* setup([agent], { [agent]: [{ text: "Approve?" }, finish("confirmed")] })
      const run = yield* terminalRun(s.gate, s.args(s.db))
      const id = yield* shown(run, promptFor(agent))
      if (side === "a") {
        // The human speaks first on side A, so the first question is the parent's opening message.
        expect(output(run)).toContain('question: {"topic":"question"}')
        yield* run.type("begin\n")
      }
      yield* shown(run, /question: Approve\?\s+(?:spindle: )?child [^\n]+ awaits a human:/u)
      const role = side === "b" ? "assistant" : "user"
      yield* query(
        s.db,
        "UPDATE messages SET content='Delete \u001B[2J all?' WHERE thread_id=? AND role=? RETURNING id",
        [id, role],
      )
      yield* run.type("yes\n")
      yield* shown(run, /question: Delete \\x1b\[2J all\?/u)
      expect((yield* answers(s.db, id)).map((row) => row.content)).not.toContain("yes")
      yield* run.type("no\n")
      expect(yield* run.exit, output(run)).toBe(0)
      expect((yield* answers(s.db, id)).map((row) => row.content)).toContain("no")
    }),
  )
}

scenario("the prompt still asks when the child's stored secrets cannot be read", () =>
  Effect.gen(function* () {
    const s = yield* setup(["approver"], { approver: [{ text: "First?" }, finish("confirmed")] })
    const run = yield* terminalRun(s.gate, s.args(s.db))
    const id = yield* shown(run, promptFor("approver"))
    const [root] = yield* query(s.db, "SELECT id, classified FROM threads WHERE parent_id IS NULL")
    yield* query(s.db, "UPDATE threads SET classified='unreadable' WHERE id=? RETURNING id", [root?.id])
    yield* query(s.db, "UPDATE messages SET content='Edited?' WHERE thread_id=? AND role='assistant' RETURNING id", [
      id,
    ])
    yield* run.type("stale\n")
    yield* shown(run, /the question cannot be shown: [^\n]+\s+(?:spindle: )?child [^\n]+ awaits a human:/u)
    expect(output(run)).not.toContain("Edited?")
    yield* query(s.db, "UPDATE threads SET classified=? WHERE id=? RETURNING id", [root?.classified, root?.id])
    yield* run.type("current\n")
    expect(yield* run.exit, output(run)).toBe(0)
    expect((yield* answers(s.db, id)).map((row) => row.content)).toContain("current")
  }),
)

scenario("the prompt redacts a question with a secret that only the child holds", () =>
  Effect.gen(function* () {
    const s = yield* setup(["asker"], {
      asker: [{ toolCalls: [{ name: "keep", arguments: {} }] }, { text: "Approve?" }],
    })
    const root = yield* project(s, {
      "prompts/asker.ts": `import { z } from "zod"
export default {name:"asker",model:"asker",toolDescription:"Asks",prompt:"Ask.",tools:["keep"],requiredSchema:z.object({topic:z.string()})}`,
      "tools/keep.ts": `import { z } from "zod"
export default {description:"Keeps a secret",args:z.object({}),execute:async state=>{
  await state.setEnv("CHILD_ONLY","child-only-value",{type:"secret"});return {status:"success",result:"kept"}}}`,
    })
    const flags = ["--dir", root, "--db", s.db, "--script", s.script]
    const first = yield* spindleWith(s.gate, ["run", "lead", "-m", "go", ...flags])
    expect(yield* first.exit, output(first)).toBe(0)
    yield* query(s.db, "UPDATE messages SET content='Use child-only-value?' WHERE content='Approve?' RETURNING id")
    const [lead] = yield* query(s.db, "SELECT id FROM threads WHERE parent_id IS NULL")
    const again = yield* terminalRun(s.gate, ["send", String(lead?.id), "-m", "more", ...flags])
    yield* shown(again, promptFor("asker"), "next command")
    expect(output(again)).toContain("question: Use [redacted]?")
    expect(output(again)).not.toContain("child-only-value")
    yield* again.type("\u0004")
    yield* again.exit
  }),
)

scenario("the prompt masks a secret that only the command still knows before it escapes control characters", () =>
  Effect.gen(function* () {
    const s = yield* setup(["asker"], {
      asker: [{ toolCalls: [{ name: "keep", arguments: {} }] }, { text: "Approve?" }],
    })
    const root = yield* project(s, {
      "prompts/asker.ts": `import { z } from "zod"
export default {name:"asker",model:"asker",toolDescription:"Asks",prompt:"Ask.",tools:["keep"],requiredSchema:z.object({topic:z.string()})}`,
      // The child's record holds the second value, and this process printed under the first.
      "tools/keep.ts": `import { z } from "zod"
export default {description:"Keeps a secret",args:z.object({}),execute:async state=>{
  await state.setEnv("CHILD_ONLY","first\\u0007value",{type:"secret"})
  await state.setEnv("CHILD_ONLY","second-value",{type:"secret"});return {status:"success",result:"kept"}}}`,
    })
    const run = yield* terminalRun(s.gate, [
      "run",
      "lead",
      "-m",
      "go",
      "--dir",
      root,
      "--db",
      s.db,
      "--script",
      s.script,
    ])
    const id = yield* shown(run, promptFor("asker"), "no early exit")
    yield* query(s.db, "UPDATE messages SET content=? WHERE thread_id=? AND content='Approve?' RETURNING id", [
      "Use first\u0007value?",
      id,
    ])
    yield* run.type("stale\n")
    yield* shown(run, /question: Use [^\n]+/u, "no early exit")
    expect(output(run)).toContain("question: Use [redacted]?")
    yield* run.type("\u0004")
    yield* run.exit
  }),
)

scenario("chat serves child output and returns stdin to the root after its blocking human prompt", () =>
  Effect.gen(function* () {
    const s = yield* setup(["clerk"])
    const session = yield* chat(s.gate, ["lead", "--dir", dir, "--script", s.script, "--db", s.db], {
      view: "terminal",
    })
    yield* shown(session, /(?:^|\n)> /u)
    yield* session.type("go\n")
    const id = yield* shown(session, promptFor("clerk"))
    expect(output(session)).toContain("Approve?")
    yield* session.type("child answer\n")
    yield* shown(session, /root settled/u, "spindle: resume")
    yield* session.type("second root input\n")
    yield* shown(session, /next root reply/u, "spindle: resume")
    yield* session.type("\u0004")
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
    yield* shown(session, /(?:^|\n)> /u)
    yield* session.type("go\n")
    try {
      yield* until(
        "held review or parent return",
        Effect.map(exists(s.at("tool-entered-review")), (seen) => seen || output(session).includes(settledRoot)),
      )
      expect(yield* exists(s.at("tool-entered-review")), output(session)).toBe(true)
      yield* session.signal("SIGINT")
      yield* shown(session, /stopping.*current operation/iu)
      expect(yield* query(s.db, "SELECT run_state FROM threads ORDER BY rowid")).toEqual([
        { run_state: "running" },
        { run_state: "running" },
      ])
      yield* session.signal("SIGINT")
      yield* shown(session, /aborting/iu)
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
      expect(yield* query(s.db, "SELECT wait_id FROM subagent_waits")).toStrictEqual([])
      yield* session.signal("SIGINT")
      expect(yield* session.exit, output(session)).toBe(0)
    } finally {
      yield* touch(s.at("release-review"))
    }
  }),
)

scenario("a creation hook's local wait prompts for its parked grandchild before the root's first send", () =>
  Effect.gen(function* () {
    const s = yield* setup([])
    const fs = yield* FileSystem.FileSystem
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
    ).toStrictEqual([])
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
        yield* shown(session, /(?:^|\n)> /u)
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
        yield* shown(session, /root settled/u, "spindle: resume")
        yield* session.type("\u0004")
      }
      expect(yield* session.exit, output(session)).toBe(0)
      expect(yield* query(s.db, "SELECT wait_id FROM subagent_waits")).toStrictEqual([])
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
        yield* run.type("\u0004")
        if (file) {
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
        } else {
          expect(yield* run.exit, output(run)).toBe(1)
          expect(output(run).split(memoryAbortLine(id))).toHaveLength(2)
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
        expect(output(session)).toMatch(new RegExp(memoryAbortLine(uid).replaceAll(/[.()]/gu, "\\$&"), "u"))
        expect(output(session)).not.toContain("next root reply")
        return
      }
      const id = yield* shown(
        session,
        new RegExp(`child (${uid}) \\(clerk\\) awaits a human\\. Answer with: [^\\n]+ '<answer>'`, "u"),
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
    yield* shown(session, /(?:^|\n)> /u)
    yield* session.type("go\n")
    const id = yield* shown(session, promptFor("asker"), "spindle: resume")
    yield* session.type("approval-for-child\n")
    yield* until(
      "the root prompt after the child's answer",
      Effect.sync(() => output(session).split(/(?:^|\n)> /u).length >= 3),
    )
    yield* session.type("\u0004")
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
    yield* shown(session, /(?:^|\n)> /u)
    expect(yield* planned(s.db)).toMatchObject({ status: "success", result: "creation answer" })
    yield* session.type("\u0004")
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
    yield* run.type("\u0003")
    yield* shown(run, /stopping .*after its current operation/u)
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
    expect(sent).toStrictEqual([])
    expect(output(run)).toMatch(/the message was not sent/u)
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
    // Startup checks {} with this schema once, before any creation (Client API design note rule 15).
    let startup = true
    const gate = async () => {
      if (startup) {
        startup = false
        return true
      }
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
      yield* session.type("\u0003")
      yield* shown(session, /stopping .*after (?:its|the) current operation/u)
      yield* touch(env.SPINDLE_TEST_ALLOW)
      yield* shown(session, promptFor("approver"))
      yield* session.type("approved\n")
      if (command === "chat") {
        yield* shown(session, /(?:^|\n)> /u)
        yield* session.type("\u0004")
      }
      expect(yield* session.exit, output(session)).toBe(0)
      expect(yield* planned(s.db)).toMatchObject({ status: "success", result: "finished approval" })
      expect(yield* query(s.db, "SELECT run_reason FROM threads WHERE agent_id='bootstrap'")).not.toContainEqual({
        run_reason: "fatal_error",
      })
    }),
  )
}

scenario("the third Ctrl-C ends a chat whose creation output is stuck", () =>
  Effect.gen(function* () {
    const s = yield* setup([], { approver: [{ text: "x".repeat(2 * 1024 * 1024) }] })
    const root = yield* project(s, {
      "agents/bootstrap.ts": gatedBootstrap["agents/bootstrap.ts"],
      // The hook outlives the abort, so the chat is still creating its thread at the third press.
      "hooks/start_approver.ts": `export default {id:"start_approver",hook:"after_thread_created",
    execute:async state=>{await state.invokeTool("subagent_create",{agent:"approver",name:"plan"});await new Promise(()=>{})}}`,
    })
    // Nothing reads the output.
    const script = 'mkfifo "$SPINDLE_GATE_DIR/out"; exec 3<> "$SPINDLE_GATE_DIR/out"; exec "$@" >&3'
    const session = yield* shell(s.gate, script, [
      "chat",
      "bootstrap",
      "--dir",
      root,
      "--script",
      s.script,
      "--db",
      s.db,
    ])
    yield* until(
      "the child's reply",
      query(s.db, "SELECT id FROM messages WHERE role='assistant'").pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orElseSucceed(() => false),
      ),
    )
    yield* Effect.sleep("500 millis")
    const gone = Effect.map(processAlive(session.pid), (alive) => !alive)
    for (let press = 0; press < 3 && !(yield* gone); press += 1) {
      yield* session.signal("SIGINT")
      yield* Effect.sleep("700 millis")
    }
    yield* until("the chat to exit", gone)
  }),
)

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
      yield* session.type("\u0004")
      expect(yield* session.exit, output(session)).toBe(0)
      expect(output(session)).not.toMatch(/Answer with:|cannot be answered from another process|did not settle/u)
      if (file) {
        expect(yield* query(db, "SELECT run_reason FROM threads WHERE agent_id='bootstrap'")).not.toContainEqual({
          run_reason: "fatal_error",
        })
      }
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
    expect(output(session)).toMatch(
      /(?:^|\n)\[plan\] Approve\?\n(?:spindle: )?question: Approve\?\n(?:spindle: )?child \S+ \(clerk\) awaits a human:/u,
    )
    yield* session.type("\u0004")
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
    yield* shown(session, /(?:^|\n)> /u, "\0")
    yield* session.type("\u0004")
    expect(yield* session.exit, output(session)).toBe(0)
    expect(output(session)).toContain("[elsewhere] Read the opening note.")
    expect(output(session).split(reply)).toHaveLength(2)
  }),
)

// Recheck 3: a root reply that a creation hook corrected after it printed prints again on the first flush.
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
    yield* shown(session, /(?:^|\n)> /u, "\0")
    yield* session.type("\u0004")
    expect(yield* session.exit, output(session)).toBe(0)
    expect(output(session)).toContain("Final root reply: shipment postponed.")
  }),
)

// Recheck 4: a redacted root reply that creation's printer wrote does not print again, because the flush compares the
// text as printed, not the stored content.
scenario("chat prints a redacted root reply stored during its creation once", () =>
  Effect.gen(function* () {
    const s = yield* setup([], { lead: [{ text: "Root model replied once." }] })
    const root = yield* project(s, {
      ...queuesRootNote,
      "hooks/queue_note.ts": `import { existsSync } from "node:fs"
        export default {id:"queue_note",hook:"after_thread_created",execute:async state=>{
          await state.setEnv("HIDDEN_WORD","model replied",{type:"secret"})
          await state.queueMessage({role:"user",content:"Read the opening note."})
          while (!existsSync(process.env.SPINDLE_TEST_ALLOW)) await new Promise((resolve) => setTimeout(resolve, 10))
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
    yield* shown(session, /(?:^|\n)> /u, "\0")
    yield* session.type("\u0004")
    expect(yield* session.exit, output(session)).toBe(0)
    expect(output(session)).not.toContain("model replied")
    expect(output(session).split("Root [redacted] once.")).toHaveLength(2)
  }),
)
