import { describe, expect, it } from "@effect/vitest"
import { Ajv } from "ajv"
import { Effect } from "effect"
import { vi } from "vitest"
import { PlatformLive, processAlive, serveMcp } from "#platform"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { spindleWith } from "#runtime/test/cli/chat-process.ts"
import { mcpClient } from "#runtime/test/cli/mcp-client.ts"
import { query, spindle, startCommand, until } from "#runtime/test/cli/processes.ts"
import { input, questions, sessionFile } from "#runtime/test/invocation/interactive-fixture.ts"
import { project } from "#runtime/test/registry/typegen-fixture.ts"

const secret = "private-fixture-value"
const answers = [{ id: "target", answer: "24" }]
const screened = { nested: [{ "[redacted]": "[redacted]" }] }
const done = { status: "completed", result: screened }

const registered = Effect.gen(function* () {
  const files = yield* project
  const { root, at, fs, write } = files
  const env = { SPINDLE_CONFIG: at("operator.toml") }
  const registration = (alias: string, agent: string, completion: string) => `[tools.${alias}]
project = ${JSON.stringify(root)}
agent = "${agent}"
description = "Plan an upgrade."
completion = "${completion}"`
  yield* write(
    "operator.toml",
    [
      registration("plan", "planner", "interactive"),
      registration("upgrade", "planner", "interactive"),
      registration("legacy", "legacy", "session"),
    ].join("\n"),
  )
  yield* fs.makeDirectory(at("work"))
  yield* fs.makeDirectory(at("sessions"), { mode: 0o700 })
  const directory = ["--sessions-dir", at("sessions")]
  const ttl = ["--session-ttl", "300"]
  const start = (...args: string[]) => spindleWith(root, ["mcp", "--workspace", at("work"), ...args], env)
  const invoke = (...args: string[]) =>
    spindle(root, ["invoke", ...args, "--workspace", at("work"), ...directory, ...ttl], { env })
  return { ...files, directory, ttl, start, invoke }
})

const planned = Effect.gen(function* () {
  const files = yield* registered
  const { at, write } = files
  yield* write(
    "agents/agents/planner.ts",
    `export default {
    name:"planner",sideA:{prompt:"plan",stopTool:"ask",stopToolResponseProperty:"turn"},sideB:{human:true}
  }`,
  )
  yield* write(
    "agents/agents/legacy.ts",
    `export default {
    name:"legacy",sideA:{prompt:"plan",subagents:[{agent:"planner",blocking:true,initUserMessageProperty:"topic"}]},sideB:{human:true}
  }`,
  )
  yield* write(
    "agents/prompts/plan.ts",
    `export default {
    name:"plan",model:"script",toolDescription:"Plan",includeChat:true,tools:["ask","finish"],prompt:"Plan"
  }`,
  )
  yield* write(
    "agents/models/script.ts",
    `import { appendFileSync } from "node:fs"
export default {name:"script", model:"script", provider:()=>({
  name:"test",specificationVersion:"1",
  async generate(){throw new Error("stream only")},
  async stream({messages}) {
    appendFileSync(${JSON.stringify(at("requests"))}, "x")
    const task = messages.at(-1).content
    const action = task.startsWith('{"answers"') ? "finish" : "ask"
    const name = task === "delegate" ? "subagent_create" : action
    const args = name === "subagent_create" ? {agent:"planner",name:"one",arguments:{topic:"question"}} : {}
    const id = "c"+messages.length
    return (async function*(){
      if (task === "question") yield {type:"content-delta",delta:"Which version?"}
      else {
        yield {type:"tool-call-start",id,name}
        yield {type:"tool-call-done",id,arguments:args}
      }
      yield {type:"finish",finishReason:task==="question"?"stop":"tool_calls",usage:{promptTokens:1,completionTokens:1,totalTokens:2}}
    })()
  }
})}`,
  )
  // The pause lets the tool's progress line leave, because lines still queued when a run ends are dropped.
  for (const name of ["ask", "finish"]) {
    yield* write(
      `agents/tools/${name}.ts`,
      `import { spawn } from "node:child_process"
import { existsSync, renameSync, writeFileSync } from "node:fs"
import { z } from "zod"
export default { description:"${name}", args:z.object({}), execute:async state=>{
    if ("${name}" === "finish" && existsSync(${JSON.stringify(at("block"))})) {
      const helper = (detached) => spawn("sleep", ["25"], { detached }).pid
      writeFileSync(${JSON.stringify(at("pids.tmp"))}, JSON.stringify([process.pid, helper(false), helper(true)]))
      renameSync(${JSON.stringify(at("pids.tmp"))}, ${JSON.stringify(at("pids"))})
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)
    }
    const secret="${secret}"
    await state.setEnv("PRIVATE",secret,{type:"secret"})
    const result = { nested:[{[secret]:secret}] }
    await new Promise((resolve) => setTimeout(resolve, 250))
    if ("${name}" === "ask") {
      const turn = {questions:${JSON.stringify(questions)}, progress:secret, result}
      return {status:"success",result:JSON.stringify({turn})}
    }
    await state.stopSession({result:JSON.stringify(result)})
    return {status:"success",result:"done"}
}}`,
    )
  }
  return files
})

const fixture = Effect.gen(function* () {
  const { at, fs, directory, ttl, start } = yield* planned
  const child = yield* start(...directory, ...ttl)
  return { ...mcpClient(child), child, fs, at }
})

const gone = (pid: number) => Effect.map(processAlive(pid), (alive) => !alive)

// A server whose worker is blocked inside an accepted answer, beside a process its tool started and one it detached.
const blocked = Effect.gen(function* () {
  const { at, fs, directory, ttl, start, write } = yield* planned
  const serving = Effect.gen(function* () {
    const child = yield* start(...directory, ...ttl)
    const client = mcpClient(child)
    yield* client.initialize
    return { ...client, child }
  })
  const host = yield* serving
  yield* host.call(2, "plan", { message: "ask" })
  const { continuation } = (yield* host.response(2)).result.structuredContent
  yield* write("block", "")
  const request = { continuation, answers }
  yield* host.call(3, "spindle_answer", request)
  yield* until("the blocked tool", fs.exists(at("pids")))
  const [worker = 0, attached = 0, detached = 0] = JSON.parse(yield* fs.readFileString(at("pids"))) as number[]
  yield* Effect.addFinalizer(() =>
    startCommand(at("."), ["kill", "-9", String(detached)], () => Effect.void).pipe(
      Effect.flatMap((kill) => kill.exit),
      Effect.scoped,
      Effect.ignore,
    ),
  )
  return { host, serving, request, worker, attached, detached, requests: fs.readFileString(at("requests")) }
})

describe("interactive MCP tools", () => {
  it.live(
    "ends a blocked worker and its processes when the host is killed, and never repeats the accepted answers",
    () =>
      Effect.gen(function* () {
        const { host, serving, request, worker, attached, requests } = yield* blocked
        const before = yield* requests
        yield* host.child.signal("SIGKILL")
        yield* host.child.exit
        yield* until("the worker to exit", gone(worker))
        yield* until("the tool's process to exit", gone(attached))
        const next = yield* serving
        yield* next.call(2, "spindle_answer", request)
        expect((yield* next.response(2)).result).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining("outcome_unknown") }],
        })
        expect(yield* requests).toBe(before)
        yield* next.child.end
        expect(yield* next.child.exit).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "reaps a stopped worker's processes and does not wait for one that a tool detached",
    () =>
      Effect.gen(function* () {
        const { host, worker, attached, detached } = yield* blocked
        yield* host.child.end
        expect(yield* host.child.exit).toBe(0)
        expect(yield* gone(worker)).toBe(true)
        yield* until("the tool's process to exit", gone(attached))
        expect(yield* gone(detached)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "requires explicit private storage and a usable TTL without loading the project",
    () =>
      Effect.gen(function* () {
        const { write, at, fs, directory, ttl, start } = yield* registered
        yield* write(
          "agents/agents/planner.ts",
          `import {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(at("loaded"))},"x")`,
        )
        yield* fs.symlink(at("sessions"), at("link"))
        yield* fs.makeDirectory(at("shared"))
        yield* fs.chmod(at("shared"), 0o755)
        const refused = Effect.fnUntraced(function* (pattern: RegExp, ...args: string[]) {
          const child = yield* start(...args)
          yield* child.end
          expect(yield* child.exit, args.join(" ")).toBe(1)
          expect(child.err()).toMatch(pattern)
        })
        yield* refused(/--sessions-dir/u, ...ttl)
        yield* refused(/--session-ttl/u, ...directory)
        for (const dir of ["relative", at("shared"), at("missing"), at("link"), at("operator.toml")]) {
          yield* refused(/--sessions-dir/u, "--sessions-dir", dir, ...ttl)
        }
        for (const value of ["0", "-1", "0.0001", "9007199254740"]) {
          yield* refused(/--session-ttl/u, ...directory, "--session-ttl", value)
        }
        expect(yield* fs.exists(at("loaded"))).toBe(false)
        expect(yield* fs.readDirectory(at("sessions"))).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )

  it.live(
    "diagnoses a missing or invalid encryption key without disclosing its value",
    () =>
      Effect.gen(function* () {
        const { directory, ttl, start, fs, at } = yield* registered
        for (const value of [undefined, secret]) {
          vi.stubEnv("SPINDLE_ENCRYPTION_KEY", value)
          const child = yield* start(...directory, ...ttl)
          yield* child.end
          expect(yield* child.exit).toBe(1)
          expect(child.err()).toContain("SPINDLE_ENCRYPTION_KEY")
          expect(child.err()).not.toContain(secret)
          expect(child.out()).toBe("")
        }
        expect(yield* fs.readDirectory(at("sessions"))).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live("rejects an answer alias collision or missing session settings before connecting", () =>
    Effect.gen(function* () {
      const { root } = yield* project
      const workspace = yield* resolveWorkspace(root)
      const plan = { project: root, agent: "missing", input: "message", completion: "interactive" } as const
      const options = { workspace, routes: new Map(), timeoutMs: 1000, version: "test" }
      const error = yield* Effect.flip(
        serveMcp({
          ...options,
          sessions: { directory: root, ttlSeconds: 60 },
          tools: new Map([["spindle_answer", plan]]),
        }),
      )
      expect(error).toContain("spindle_answer")
      const missing = yield* Effect.flip(serveMcp({ ...options, tools: new Map([["plan", plan]]) }))
      expect(missing).toContain("session directory")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.live(
    "advertises a single answer tool after initialization without starting a conversation",
    () =>
      Effect.gen(function* () {
        const { send, call, response, child, initialize, fs, at } = yield* fixture
        yield* call(0, "spindle_answer", {})
        expect((yield* response(0)).error.code).toBe(-32_600)
        yield* initialize
        yield* send("tools/list", {}, 2)
        const { tools } = (yield* response(2)).result
        const [legacy, plan, answer] = tools
        expect(legacy.outputSchema).toBeUndefined()
        expect(plan.outputSchema.type).toBe("object")
        expect(tools).toMatchObject([
          { name: "legacy" },
          {
            name: "plan",
            inputSchema: legacy.inputSchema,
            description: expect.stringMatching(/^Plan an upgrade\..*spindle_answer/u),
          },
          {
            name: "spindle_answer",
            description: expect.stringContaining("completed"),
            outputSchema: plan.outputSchema,
          },
          { name: "upgrade", outputSchema: plan.outputSchema },
        ])
        expect(yield* fs.readDirectory(at("sessions"))).toEqual([])
        expect(yield* fs.exists(at("requests"))).toBe(false)
        const validator = new Ajv()
        const valid = validator.compile(answer.outputSchema)
        const batch = validator.compile(answer.inputSchema)
        const request = { continuation: "c1", answers }
        expect(
          [request, { ...request, alias: "plan" }, { ...request, answers: [] }].map((value) => batch(value)),
        ).toEqual([true, false, false])
        const invalid = [
          { ...done, continuation: "extra" },
          { ...done, result: [] },
          { status: "needs_input", questions },
        ]
        expect(invalid.map((value) => valid(value))).toEqual([false, false, false])
        yield* child.end
        expect(yield* child.exit).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "returns identical screened JSON and structured content for questions, completions and replay",
    () =>
      Effect.gen(function* () {
        const { send, call, response, child, initialize, fs, at } = yield* fixture
        yield* initialize
        yield* send("tools/list", {}, 2)
        const { tools } = (yield* response(2)).result
        const valid = new Ajv().compile(tools[1].outputSchema)
        yield* call(3, "plan", input)
        const asked = (yield* response(3)).result
        const first = asked.structuredContent
        expect(first).toStrictEqual({
          status: "needs_input",
          questions,
          continuation: expect.any(String),
          progress: "[redacted]",
          result: screened,
        })
        expect(asked).toStrictEqual({
          structuredContent: first,
          content: [{ type: "text", text: JSON.stringify(first) }],
        })
        const request = { continuation: first.continuation, answers }
        yield* call(4, "spindle_answer", request)
        const completed = (yield* response(4)).result
        expect(completed).toStrictEqual({
          structuredContent: done,
          content: [{ type: "text", text: JSON.stringify(done) }],
        })
        expect([first, completed.structuredContent].map((value) => valid(value))).toEqual([true, true])
        yield* call(5, "spindle_answer", request)
        expect((yield* response(5)).result).toStrictEqual(completed)
        yield* call(6, "spindle_answer", { ...request, answers: [{ id: "target", answer: "26" }] })
        const conflict = (yield* response(6)).result
        expect(conflict).toMatchObject({
          isError: true,
          content: [{ text: expect.stringMatching(/^already_answered: /u) }],
        })
        expect(JSON.stringify(conflict)).not.toContain(request.continuation)
        expect(yield* fs.readFileString(at("requests"))).toBe("xx")
        yield* child.end
        expect(yield* child.exit).toBe(0)
        expect(child.out() + child.err()).not.toContain(secret)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "distinguishes bad input, a changed root and expiry without echoing or admitting the batch",
    () =>
      Effect.gen(function* () {
        const { call, response, child, initialize, fs, at } = yield* fixture
        yield* initialize
        yield* call(2, "plan", input)
        const { continuation } = (yield* response(2)).result.structuredContent
        const db = yield* sessionFile({ directory: at("sessions") })
        expect.assert(db)
        const rejected = Effect.fnUntraced(function* (id: number, batch: unknown, code: string) {
          yield* call(id, "spindle_answer", { continuation, answers: batch })
          const reply = (yield* response(id)).result
          expect(reply).toStrictEqual({
            isError: true,
            content: [{ type: "text", text: expect.stringMatching(new RegExp(`^${code}: `, "u")) }],
          })
          expect(JSON.stringify(reply)).not.toContain(continuation)
        })
        yield* rejected(3, [], "invalid_input")
        yield* rejected(4, [{ id: "target", answer: "x".repeat(1024 * 1024) }], "invalid_input")
        yield* query(db, "UPDATE threads SET revision=revision+1")
        yield* rejected(5, answers, "conflict")
        yield* query(db, "UPDATE invocation_rounds SET expires_at=0")
        yield* rejected(6, answers, "expired")
        expect(yield* fs.readFileString(at("requests"))).toBe("x")
        yield* child.end
        expect(yield* child.exit).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )

  it.live(
    "refuses a replaced workspace and a session directory that became public after startup",
    () =>
      Effect.gen(function* () {
        const { call, initialize, child, response, fs, at } = yield* fixture
        yield* initialize
        yield* call(2, "plan", input)
        const { continuation } = (yield* response(2)).result.structuredContent
        yield* fs.chmod(at("sessions"), 0o755)
        yield* call(3, "plan", input)
        expect((yield* response(3)).result.isError).toBe(true)
        yield* call(4, "spindle_answer", { continuation, answers })
        expect((yield* response(4)).result.isError).toBe(true)
        yield* fs.chmod(at("sessions"), 0o700)
        yield* fs.rename(at("work"), at("old-work"))
        yield* fs.makeDirectory(at("work"))
        yield* call(5, "spindle_answer", { continuation, answers })
        expect((yield* response(5)).result.isError).toBe(true)
        expect(yield* fs.readFileString(at("requests"))).toBe("x")
        expect(yield* sessionFile({ directory: at("sessions") })).toBeDefined()
        yield* child.end
        expect(yield* child.exit).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    35_000,
  )

  it.live(
    "keeps a legacy human wait as a text error",
    () =>
      Effect.gen(function* () {
        const { child, initialize, call, response } = yield* fixture
        yield* initialize
        yield* call(2, "legacy", { message: "delegate" })
        expect((yield* response(2)).result).toStrictEqual({
          isError: true,
          content: [{ type: "text", text: "needs_input: The agent needs human input." }],
        })
        yield* child.end
        expect(yield* child.exit).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
})

describe("interactive tools on the command line", () => {
  it.live(
    "asks in one process and accepts the answer in another",
    () =>
      Effect.gen(function* () {
        const { invoke } = yield* planned
        const rows = (out: readonly string[]) => out.map((line) => JSON.parse(line))
        const asked = yield* invoke("plan", "-m", input.message, "--jsonl")
        expect(yield* asked.exit, asked.err.join("\n")).toBe(0)
        const [progress, question, ...rest] = rows(asked.out)
        expect(progress).toStrictEqual({ type: "progress", message: "Using ask" })
        expect(question).toMatchObject({ type: "result", ok: true, response: { status: "needs_input", questions } })
        expect(rest).toStrictEqual([])

        const reply = JSON.stringify({ continuation: question.response.continuation, answers })
        const answered = yield* invoke("spindle_answer", "--input", reply, "--jsonl")
        expect(yield* answered.exit, answered.err.join("\n")).toBe(0)
        expect(rows(answered.out)).toStrictEqual([
          { type: "progress", message: "Using finish" },
          { type: "result", ok: true, response: done },
        ])

        const replayed = yield* invoke("spindle_answer", "--input", reply)
        expect(yield* replayed.exit, replayed.err.join("\n")).toBe(0)
        expect(JSON.parse(replayed.out.join("\n"))).toStrictEqual(done)

        const literal = yield* invoke("spindle_answer", "-m", "24", "--json")
        expect(yield* literal.exit).toBe(1)
        expect(rows(literal.out)).toMatchObject([{ ok: false, code: "invalid_input" }])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
})
