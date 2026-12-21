import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { answerInWorker, invokeInWorker, PlatformLive, processAlive, startInWorker } from "#platform"
import { interactiveWorkerReply } from "#runtime/invocation/interactive-result.ts"
import { failure } from "#runtime/invocation/result.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import type { JsonObject } from "#runtime/store/json.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { answerHistory, input, questions } from "#runtime/test/invocation/interactive-fixture.ts"
import { project } from "#runtime/test/registry/typegen-fixture.ts"

const resultWithProtoKey = '{"__proto__":{"polluted":true},"target":"24"}'
const answers = [{ id: "target", answer: "24" }]
const delivered = JSON.stringify({ answers })
const SECOND = 1_000_000_000n

const fixture = Effect.gen(function* () {
  const files = yield* project
  const { at, fs, root, write } = files
  const file = (name: string) => JSON.stringify(at(name))
  const wait = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)"
  yield* write(
    "agents/agents/planner.ts",
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
appendFileSync(${file("loads")}, "x")
if (existsSync(${file("hold")})) {
  writeFileSync(${file("held")}, String(process.pid))
  ${wait}
}
if (existsSync(${file("reply")})) {
  const reply = readFileSync(${file("reply")}, "utf8")
  const send = process.send.bind(process)
  process.send = (message, ...rest) => {
    if (message?.id === undefined) return send(message, ...rest)
    if (reply === "exit") process.kill(process.pid, "SIGKILL")
    return send({ ...message, result: JSON.parse(reply) }, ...rest)
  }
}
export default {
  name: "planner",
  sideA: { prompt: "plan", stopTool: "ask_caller", stopToolResponseProperty: "turn" },
  sideB: { human: true },
}`,
  )
  yield* write(
    "agents/prompts/plan.ts",
    `export default {
  name: "plan", model: "scripted", toolDescription: "Plan", includeChat: true,
  tools: ["ask_caller", "finish"], prompt: "Plan the upgrade",
}`,
  )
  yield* write(
    "agents/models/scripted.ts",
    `import { appendFileSync, existsSync, writeFileSync } from "node:fs"
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
export default { name: "scripted", model: "scripted", provider: () => ({
  name: "test", specificationVersion: "1",
  async generate() { throw new Error("stream only") },
  async stream({ messages }) {
    appendFileSync(${file("requests")}, "x")
    writeFileSync(${file("worker")}, String(process.pid))
    if (existsSync(${file("block")})) {
      writeFileSync(${file("blocked")}, String(process.pid))
      ${wait}
    }
    const answered = String(messages.at(-1).content).startsWith('{"answers"')
    const question = ${JSON.stringify({ progress: "Reviewing web-api", questions })}
    const [name, args] = answered ? ["finish", {}] : ["ask_caller", question]
    const id = "call" + messages.length
    return (async function* () {
      yield { type: "tool-call-start", id, name }
      yield { type: "tool-call-done", id, arguments: args }
      yield { type: "finish", finishReason: "tool_calls", usage }
    })()
  }
}) }`,
  )
  yield* write(
    "agents/tools/ask_caller.ts",
    `import { z } from "zod"
export default {
  description: "Ask the caller",
  args: z.object({ questions: z.array(z.object({ id: z.string(), prompt: z.string() })), progress: z.string().optional() }),
  execute: async (_state, turn) => ({ status: "success", result: JSON.stringify({ turn }) }),
}`,
  )
  yield* write(
    "agents/tools/finish.ts",
    `import { z } from "zod"
export default {
  description: "Finish", args: z.object({}),
  execute: async (state) => {
    await state.stopSession({ result: ${JSON.stringify(resultWithProtoKey)} })
    return { status: "success", result: "done" }
  },
}`,
  )
  yield* write(
    "other/agents/agents/other.ts",
    `import { appendFileSync } from "node:fs"
appendFileSync(${file("unselected-loads")}, "x")
export default { name: "other", sideA: { prompt: "other" }, sideB: { human: true } }`,
  )
  yield* fs.makeDirectory(at("work"))
  yield* fs.makeDirectory(at("sessions"), { mode: 0o700 })
  const registration = (projectRoot: string, agent: string) =>
    ({ project: projectRoot, agent, input: "message", completion: "session" }) as const
  const turn = {
    workspace: yield* resolveWorkspace(at("work")),
    tools: [
      ["plan_upgrade", registration(root, "planner")],
      ["other", registration(at("other"), "other")],
    ] as [string, ReturnType<typeof registration>][],
    routes: [],
    directory: at("sessions"),
    ttlSeconds: 300,
  }
  const within = (seconds: bigint) => Effect.map(Clock.monotonicTimeNanos, (now) => now + seconds * SECOND)
  const start = (onProgress?: (line: string) => void) =>
    Effect.flatMap(within(30n), (deadline) =>
      startInWorker({ ...turn, alias: "plan_upgrade", payload: input }, deadline, onProgress),
    )
  const answer = (payload: JsonObject, onProgress?: (line: string) => void) =>
    Effect.flatMap(within(30n), (deadline) => answerInWorker({ ...turn, payload }, deadline, onProgress))
  const read = (name: string) => fs.readFileString(at(name)).pipe(Effect.orElseSucceed(() => ""))
  const pidOf = (name: string) => Effect.map(fs.readFileString(at(name)), Number)
  const marked = (name: string) =>
    until(
      name,
      Effect.map(read(name), (pid) => Number(pid) > 0),
    )
  const begin = Effect.gen(function* () {
    const started = yield* start()
    if (!started.ok || started.response.status !== "needs_input") {
      return yield* Effect.die(new Error("Expected an initial question"))
    }
    return started.response.continuation
  })
  const history = answerHistory({ directory: turn.directory })
  return { ...files, turn, within, start, answer, read, pidOf, marked, begin, history }
})

const reaped = (pid: number) => Effect.map(processAlive(pid), (alive) => !alive)

describe("interactive invocation workers", () => {
  it.live(
    "runs each turn in its own reaped worker and loads only the authenticated registration",
    () =>
      Effect.gen(function* () {
        const { start, answer, read, pidOf, history } = yield* fixture
        const started = yield* start()
        expect(started).toStrictEqual({
          ok: true,
          response: {
            status: "needs_input",
            continuation: expect.any(String),
            progress: "Reviewing web-api",
            questions,
          },
        })
        expect.assert(started.ok && started.response.status === "needs_input")
        const asking = yield* pidOf("worker")
        expect(yield* reaped(asking)).toBe(true)
        expect(yield* history).toMatchObject({ rounds: [{ state: "waiting" }], holders: [] })

        const forged = yield* answer({ continuation: "forged", answers })
        expect(forged).toMatchObject({ ok: false, code: "invalid_input" })
        expect(yield* read("loads")).toBe("x")

        const request = { continuation: started.response.continuation, answers }
        const done = yield* answer(request)
        expect.assert(done.ok && done.response.status === "completed")
        const { result } = done.response
        const finishing = yield* pidOf("worker")
        expect({
          result: JSON.stringify(result),
          ownKey: Object.hasOwn(result, "__proto__"),
          prototype: Object.getPrototypeOf(result) === Object.prototype,
          separate: finishing !== asking,
          reaped: yield* reaped(finishing),
          replay: yield* answer(request),
          requests: yield* read("requests"),
          loads: yield* read("loads"),
          other: yield* read("unselected-loads"),
          answers: (yield* history).answers,
        }).toStrictEqual({
          result: resultWithProtoKey,
          ownKey: true,
          prototype: true,
          separate: true,
          reaped: true,
          replay: done,
          requests: "xx",
          loads: "xxx",
          other: "",
          answers: [input.message, delivered],
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "sends status lines to a listening host before each kind of call returns",
    () =>
      Effect.gen(function* () {
        const { start, answer, turn, within } = yield* fixture
        const lines: string[] = []
        const listen = (line: string) => {
          lines.push(line)
        }
        const started = yield* start(listen)
        expect.assert(started.ok && started.response.status === "needs_input")
        expect(lines).toStrictEqual(["Using ask_caller"])
        const done = yield* answer({ continuation: started.response.continuation, answers }, listen)
        expect(done).toMatchObject({ ok: true, response: { status: "completed" } })
        expect(lines).toStrictEqual(["Using ask_caller", "Using finish"])
        const { workspace, tools, routes } = turn
        const [[alias, tool] = expect.fail("no registration")] = tools
        const single = { alias, tool, workspace, routes, payload: input }
        expect(yield* invokeInWorker(single, yield* within(30n), listen)).toMatchObject({ code: "no_result" })
        expect(lines).toStrictEqual(["Using ask_caller", "Using finish", "Using ask_caller"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.effect(
    "times out a synchronously blocked worker at the caller's deadline and reaps it",
    () =>
      Effect.gen(function* () {
        const { turn, within, write, marked, pidOf } = yield* fixture
        yield* write("block", "")
        const running = yield* Effect.forkScoped(
          Effect.flatMap(within(60n), (deadline) =>
            startInWorker({ ...turn, alias: "plan_upgrade", payload: input }, deadline),
          ),
        )
        yield* TestClock.withLive(marked("blocked"))
        const blocked = yield* pidOf("blocked")
        yield* TestClock.adjust("60 seconds")
        expect(yield* Fiber.join(running)).toStrictEqual(failure("timeout"))
        expect(yield* reaped(blocked)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "reaps a worker cancelled before admission and lets the same answers through later",
    () =>
      Effect.gen(function* () {
        const { answer, begin, write, at, fs, read, pidOf, marked, history } = yield* fixture
        const request = { continuation: yield* begin, answers }
        yield* write("hold", "")
        const running = yield* Effect.forkScoped(answer(request))
        yield* marked("held")
        yield* Fiber.interrupt(running)
        expect(yield* reaped(yield* pidOf("held"))).toBe(true)
        expect(yield* history).toMatchObject({ rounds: [{ state: "waiting" }], answers: [input.message] })

        yield* fs.remove(at("hold"))
        expect(yield* answer(request)).toMatchObject({ ok: true, response: { status: "completed" } })
        expect(yield* read("requests")).toBe("xx")
        expect((yield* history).answers).toStrictEqual([input.message, delivered])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "reports an admitted answer as in progress until cancellation and never delivers it again",
    () =>
      Effect.gen(function* () {
        const { answer, begin, write, at, fs, read, pidOf, marked, history } = yield* fixture
        const request = { continuation: yield* begin, answers }
        yield* write("block", "")
        const running = yield* Effect.forkScoped(answer(request))
        yield* marked("blocked")
        expect(yield* answer(request)).toMatchObject({ ok: false, code: "in_progress" })
        expect((yield* history).rounds).toMatchObject([{ state: "accepted", expires_at: null }])
        expect(yield* read("requests")).toBe("xx")

        yield* Fiber.interrupt(running)
        expect(yield* reaped(yield* pidOf("blocked"))).toBe(true)

        yield* fs.remove(at("block"))
        expect(yield* answer(request)).toMatchObject({ ok: false, code: "outcome_unknown" })
        expect(yield* answer({ ...request, answers: [{ id: "target", answer: "22" }] })).toMatchObject({
          ok: false,
          code: "already_answered",
        })
        expect(yield* read("requests")).toBe("xx")
        expect(yield* history).toMatchObject({
          rounds: [{ state: "accepted", expires_at: expect.any(Number), response: null }],
          answers: [input.message, delivered],
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "commits the response before the reply, so a worker that dies before IPC can be replayed",
    () =>
      Effect.gen(function* () {
        const { answer, begin, write, at, fs, read, pidOf, history } = yield* fixture
        const request = { continuation: yield* begin, answers }
        yield* write("reply", "exit")
        expect(yield* answer(request)).toStrictEqual(failure("failed"))
        expect(yield* reaped(yield* pidOf("worker"))).toBe(true)
        expect(yield* history).toMatchObject({ rounds: [{ state: "published" }] })

        yield* fs.remove(at("reply"))
        const replayed = yield* answer(request)
        expect.assert(replayed.ok && replayed.response.status === "completed")
        expect(JSON.stringify(replayed.response.result)).toBe(resultWithProtoKey)
        expect(yield* read("requests")).toBe("xx")
        expect((yield* history).answers).toStrictEqual([input.message, delivered])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "fails a reply that breaks the interactive contract",
    () =>
      Effect.gen(function* () {
        const { start, write } = yield* fixture
        yield* write("reply", JSON.stringify({ ok: true, response: { status: "completed", result: [] } }))
        expect(yield* start()).toStrictEqual(failure("failed"))
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it("checks the response shape, failure codes and size limits at the worker boundary", () => {
    const completed = { status: "completed", result: JSON.parse(resultWithProtoKey) }
    const asked = { status: "needs_input", continuation: "c1", questions }
    const accepted = [
      { ok: true, response: completed },
      { ok: true, response: asked },
      failure("invalid_config", "x".repeat(512)),
      { ok: false, code: "outcome_unknown", message: "retry" },
    ]
    const rejected = [
      { ok: true, response: { ...completed, result: [] } },
      { ok: true, response: completed, extra: true },
      { ok: true, response: { ...asked, questions: [] } },
      { ok: true, response: { status: "completed", result: { text: "x".repeat(1024 * 1024) } } },
      { ok: true, response: { status: "completed", result: { count: 2 ** 53 } } },
      { ok: false, code: "unknown", message: "failed" },
      { ok: false, code: "toString", message: "failed" },
      failure("invalid_config", "x".repeat(513)),
      { ...failure("failed"), extra: true },
    ]
    expect(accepted.map((reply) => interactiveWorkerReply.safeParse(reply).success)).toStrictEqual(
      accepted.map(() => true),
    )
    expect(rejected.map((reply) => interactiveWorkerReply.safeParse(reply).success)).toStrictEqual(
      rejected.map(() => false),
    )
    const kept = interactiveWorkerReply.parse(
      JSON.parse(`{"ok":true,"response":{"status":"completed","result":${resultWithProtoKey}}}`),
    )
    expect.assert(kept.ok && kept.response.status === "completed")
    expect(Object.hasOwn(kept.response.result, "__proto__")).toBe(true)
  })
})
