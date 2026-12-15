import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive, processAlive } from "#platform"
import { processGroup, spindle, until } from "#runtime/test/cli/processes.ts"
import { project } from "#runtime/test/registry/typegen-fixture.ts"

const registered = Effect.gen(function* () {
  const fixture = yield* project
  const { at, root, write } = fixture
  yield* write(
    "operator.toml",
    `[tools.ask]
project = ${JSON.stringify(root)}
agent = "expert"
config_id = "example.expert"
completion = "reply"

[tools.structured]
project = ${JSON.stringify(root)}
agent = "expert"
input = "structured"

[tools.finish]
project = ${JSON.stringify(root)}
agent = "expert"
config_id = "example.expert"`,
  )
  const run = (...args: string[]) =>
    spindle(root, ["invoke", ...args], {
      cwd: at("work"),
      env: { SPINDLE_CONFIG: at("operator.toml") },
    })
  yield* write("work/agents.toml", '[agents."example.expert"]\nformat = "brief"')
  return { ...fixture, run }
})

const expert = Effect.gen(function* () {
  const fixture = yield* registered
  const { at, write } = fixture
  yield* write(
    "agents/agents/expert.ts",
    `import { writeFileSync } from "node:fs"
process.send?.({ ok: true, text: "premature answer" })
process.stdout.write("definition noise")
process.stderr.write("private diagnostics")
writeFileSync(${JSON.stringify(at("pid"))}, String(process.pid))
setInterval(() => {}, 1000)
export default { name: "expert", sideA: { prompt: "ask" }, sideB: { human: true } }`,
  )
  yield* write(
    "agents/prompts/ask.ts",
    `import { z } from "zod"
export default {
  name: "ask", model: "echo", toolDescription: "Ask", includeChat: true, tools: ["finish"],
  requiredSchema: z.object({ workspace: z.string(), config: z.object({ format: z.string() }) }),
  prompt: [{ type: "env", property: "config" }]
}`,
  )
  yield* write(
    "agents/models/echo.ts",
    `import { appendFileSync } from "node:fs"
export default { name: "echo", model: "echo", provider: () => ({
  name: "test", specificationVersion: "1",
  async generate() { throw new Error("stream only") },
  async stream({ messages }) {
    appendFileSync(${JSON.stringify(at("requests"))}, "x")
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
    const text = JSON.parse(messages[0].content).format + ":" + messages.at(-1).content
    return (async function* () {
      if (messages.at(-1).content === "finish") {
        yield { type: "tool-call-start", id: "1", name: "finish" }
        yield { type: "tool-call-done", id: "1", arguments: { text } }
        yield { type: "finish", finishReason: "tool_calls", usage }
        return
      }
      yield { type: "content-delta", delta: text }
      yield { type: "finish", finishReason: "stop", usage }
    })()
  }
}) }`,
  )
  yield* write(
    "agents/tools/finish.ts",
    `import { z } from "zod"
export default { description: "Finish", args: z.object({ text: z.string() }),
  execute: async (state, { text }) => {
    await state.stopSession({ result: text })
    return { status: "success", result: "tool output" }
  }
}`,
  )
  return fixture
})

describe("spindle invoke", () => {
  it.live(
    "isolates noisy projects, selects the workspace and prints only the registered answer",
    () =>
      Effect.gen(function* () {
        const { at, fs, run, write } = yield* expert
        const reply = yield* run("ask", "-m", "  question  ", "--json")
        expect(yield* reply.exit, reply.err.join("\n") + reply.out.join("\n")).toBe(0)
        expect(reply.out).toStrictEqual([JSON.stringify({ ok: true, text: "brief:  question  " })])
        expect(reply.err).toStrictEqual([])
        expect(yield* processAlive(Number(yield* fs.readFileString(at("pid"))))).toBe(false)

        yield* write("other/agents.toml", '[agents."example.expert"]\nformat = "explained"')
        const session = yield* run("finish", "--workspace", "../other", "--message", "finish")
        expect(yield* session.exit, session.err.join("\n")).toBe(0)
        expect(session.out).toStrictEqual(["explained:finish"])
        expect(session.err).toStrictEqual([])
        expect(yield* fs.readFileString(at("requests"))).toBe("xx")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "refuses -m for a structured tool before loading the project",
    () =>
      Effect.gen(function* () {
        const { at, fs, run } = yield* expert
        const structured = yield* run("structured", "-m", "test", "--json")
        expect(yield* structured.exit).toBe(1)
        expect(JSON.parse(structured.out.join("\n"))).toMatchObject({ ok: false, code: "invalid_config" })
        expect(yield* fs.exists(at("pid"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    15_000,
  )

  it.live(
    "reports input and configuration errors without inference or private output",
    () =>
      Effect.gen(function* () {
        const { at, fs, run, write } = yield* expert
        yield* write("work/agents.toml", '[agents."example.expert"]\nformt = "do-not-print"')
        const typo = yield* run("ask", "-m", "test", "--json")
        expect(yield* typo.exit).toBe(1)
        expect(typo.err).toStrictEqual([])
        expect(JSON.parse(typo.out.join("\n"))).toMatchObject({
          ok: false,
          code: "invalid_config",
          message: expect.stringContaining("formt"),
        })
        expect(typo.out.join("")).not.toContain("do-not-print")
        expect(yield* fs.exists(at("requests"))).toBe(false)

        const unknown = yield* run("missing", "-m", "test")
        expect(yield* unknown.exit).toBe(1)
        expect(unknown.err.join("")).toContain("spindle tools list")
        expect(unknown.out).toStrictEqual([])
        const blank = yield* run("ask", "--json", "-m", " ")
        expect(yield* blank.exit).toBe(1)
        expect(JSON.parse(blank.out.join("\n"))).toMatchObject({ ok: false, code: "invalid_input" })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "fails closed if a definition exits before sending a result",
    () =>
      Effect.gen(function* () {
        const { run, write } = yield* registered
        yield* write("agents/agents/expert.ts", 'process.stdout.write("fake answer"); process.exit(0)')
        const child = yield* run("ask", "--json", "-m", "test")
        expect(yield* child.exit).toBe(1)
        expect(JSON.parse(child.out.join("\n"))).toMatchObject({ ok: false, code: "failed" })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    15_000,
  )

  for (const stop of ["SIGINT", "SIGTERM", "timeout"] as const) {
    it.live(
      `reaps a synchronously blocked definition on ${stop}`,
      () =>
        Effect.gen(function* () {
          const { at, fs, run, write } = yield* registered
          yield* write(
            "agents/agents/expert.ts",
            `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(at("blocked"))}, String(process.pid))
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)`,
          )
          const child = yield* run("ask", "-m", "test", "--json", "--timeout", stop === "timeout" ? "5" : "15")
          yield* until("worker inside definition", fs.exists(at("blocked")))
          const pid = Number(yield* fs.readFileString(at("blocked")))
          if (stop === "SIGINT") {
            // A terminal sends Ctrl-C to the whole foreground group. Only the parent should receive it.
            expect(yield* processGroup(pid)).not.toBe(yield* processGroup(child.pid))
          }
          if (stop !== "timeout") {
            yield* child.signal(stop)
          }
          expect(yield* child.exit).toBe(1)
          expect(JSON.parse(child.out.join("\n"))).toMatchObject({
            ok: false,
            code: stop === "timeout" ? "timeout" : "cancelled",
          })
          expect(yield* processAlive(pid)).toBe(false)
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      25_000,
    )
  }
})
