import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive, processAlive } from "#platform"
import { spindleWith } from "#runtime/test/cli/chat-process.ts"
import { pidIn, processGroup, spindle } from "#runtime/test/cli/processes.ts"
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
description = "Ask a question"
completion = "reply"
config_id = "example.expert"

[tools.finish]
project = ${JSON.stringify(root)}
agent = "expert"
config_id = "example.expert"`,
  )
  const env = { SPINDLE_CONFIG: at("operator.toml") }
  const command = (...args: string[]) => spindle(root, args, { cwd: at("work"), env })
  const run = (...args: string[]) => command("invoke", ...args)
  const pipe = (...args: string[]) =>
    spindleWith(root, ["invoke", "structured", "--input", "-", "--json", "--workspace", at("work"), ...args], env)
  yield* write("work/agents.toml", '[agents."example.expert"]\nformat = "brief"')
  return { ...fixture, run, command, pipe }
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
  // The pause lets the tool's progress line leave, because lines still queued when a run ends are dropped.
  yield* write(
    "agents/tools/finish.ts",
    `import { setTimeout as pause } from "node:timers/promises"
import { z } from "zod"
export default { description: "Finish", args: z.object({ text: z.string() }),
  execute: async (state, { text }) => {
    await pause(250)
    await state.stopSession({ result: text })
    return { status: "success", result: "tool output" }
  }
}`,
  )
  return fixture
})

const structuredPrompt = (type: string) => `import { z } from "zod"
export default {
  name: "ask", model: "echo", toolDescription: "Ask", includeChat: true,
  requiredSchema: z.object({
    workspace: z.string(), config: z.object({ format: z.string() }),
    input: z.strictObject({message: z.${type}(), workspace: z.string(), id: z.number()})
  }),
  prompt: [{ type: "env", property: "config" }]
}`

const payload = JSON.stringify({ message: "café", workspace: "not-a-directory", id: 0 })

describe("spindle invoke", () => {
  it.live(
    "requires session settings for an interactive alias before loading a project or reading stdin",
    () =>
      Effect.gen(function* () {
        const { root, write, at, fs, run } = yield* expert
        yield* write(
          "operator.toml",
          `[tools.plan]
project = ${JSON.stringify(root)}
agent = "expert"
completion = "interactive"`,
        )
        const result = yield* run("plan", "-m", "start")
        expect(yield* result.exit).toBe(1)
        expect(result.err.join(" ")).toContain("--sessions-dir")
        const child = yield* spindleWith(root, ["invoke", "plan", "--input", "-", "--json", "--timeout", "5"], {
          SPINDLE_CONFIG: at("operator.toml"),
        })
        expect(yield* child.exit).toBe(1)
        expect(JSON.parse(child.out())).toMatchObject({
          ok: false,
          code: "invalid_config",
          message: expect.stringContaining("--sessions-dir"),
        })
        const both = yield* run("plan", "-m", "start", "--json", "--jsonl")
        expect(yield* both.exit).toBe(1)
        expect(both.err.join(" ")).toContain("either --json or --jsonl")
        expect(yield* fs.exists(at("pid"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live(
    "streams progress and then one result as JSON lines, on success and on failure",
    () =>
      Effect.gen(function* () {
        const { run } = yield* expert
        const session = yield* run("finish", "-m", "finish", "--jsonl")
        expect(yield* session.exit, session.err.join("\n")).toBe(0)
        expect(session.out.map((line) => JSON.parse(line))).toStrictEqual([
          { type: "progress", message: "Using finish" },
          { type: "result", ok: true, text: "brief:finish" },
        ])
        const missing = yield* run("absent", "-m", "finish", "--jsonl")
        expect(yield* missing.exit).toBe(1)
        expect(missing.out.map((line) => JSON.parse(line))).toStrictEqual([
          { type: "result", ok: false, code: "invalid_config", message: expect.stringContaining("Unknown agent tool") },
        ])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live(
    "spaces progress lines out by the requested interval",
    () =>
      Effect.gen(function* () {
        const { run, write } = yield* expert
        // The pauses let each line leave before the next, because lines still queued when a run ends are dropped.
        yield* write(
          "agents/tools/finish.ts",
          `import { setTimeout as pause } from "node:timers/promises"
import { z } from "zod"
export default { description: "Finish", args: z.object({ text: z.string() }),
  execute: async (state) => {
    for (const line of ["Reading a.ts", "Reading b.ts"]) {
      state.emit("spindle.progress", line)
      await pause(250)
    }
    await state.stopSession({ result: "done" })
    return { status: "success", result: "done" }
  }
}`,
        )
        const progress = Effect.fnUntraced(function* (...args: string[]) {
          const child = yield* run("finish", "-m", "finish", "--jsonl", ...args)
          expect(yield* child.exit, child.err.join("\n")).toBe(0)
          return child.out.map((line) => JSON.parse(line).message)
        })
        expect(yield* progress()).toStrictEqual(["Using finish", "Reading a.ts", "Reading b.ts", undefined])
        // One line and the result. Which line depends on how many arrive before the first is printed.
        expect(yield* progress("--progress-interval", "60")).toStrictEqual([expect.any(String), undefined])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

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
        expect(JSON.parse(structured.out.join("\n"))).toMatchObject({ ok: false, code: "invalid_input" })
        expect(yield* fs.exists(at("pid"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    15_000,
  )

  it.live(
    "describes only public fields without workspace settings or inference and reloads on invocation",
    () =>
      Effect.gen(function* () {
        const { at, command, fs, run, write } = yield* expert
        yield* write("agents/prompts/ask.ts", structuredPrompt("string"))
        yield* write("work/agents.toml", "[broken")
        const schema = yield* command("tools", "describe", "structured", "--json")
        expect(yield* schema.exit, schema.out.join("")).toBe(0)
        expect(schema.err).toStrictEqual([])
        expect(JSON.parse(schema.out.join(""))).toStrictEqual({
          name: "structured",
          description: "Ask a question",
          inputSchema: {
            type: "object",
            properties: { message: { type: "string" }, workspace: { type: "string" }, id: { type: "number" } },
            required: ["message", "workspace", "id"],
            additionalProperties: false,
          },
        })
        expect(yield* processAlive(Number(yield* fs.readFileString(at("pid"))))).toBe(false)
        yield* write("work/agents.toml", '[agents."example.expert"]\nformat = "brief"')
        yield* write("agents/prompts/ask.ts", structuredPrompt("boolean"))
        const stale = yield* run("structured", "--input", payload, "--json")
        expect(yield* stale.exit).toBe(1)
        expect(JSON.parse(stale.out.join(""))).toMatchObject({ ok: false, code: "invalid_input" })
        expect(stale.out.join("")).not.toContain("café")
        expect(yield* fs.exists(at("requests"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "returns a screened JSON error when a tool cannot publish its schema",
    () =>
      Effect.gen(function* () {
        const { command, fs, at } = yield* expert
        // The registration selects structured input but this prompt only declares workspace fields.
        const child = yield* command("tools", "describe", "structured", "--json")
        expect(yield* child.exit).toBe(1)
        expect(child.err).toStrictEqual([])
        expect(JSON.parse(child.out.join(""))).toMatchObject({
          ok: false,
          code: "invalid_config",
          message: expect.stringContaining("requiredSchema"),
        })
        expect(yield* fs.exists(at("requests"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    15_000,
  )

  it.live(
    "keeps caller fields inside the object for inline JSON and a full 1 MiB stdin document",
    () =>
      Effect.gen(function* () {
        const { pipe, run, write } = yield* expert
        yield* write("agents/prompts/ask.ts", structuredPrompt("string"))
        const inline = yield* run("structured", "--input", payload, "--json")
        expect(yield* inline.exit, inline.out.join("")).toBe(0)
        expect(JSON.parse(inline.out.join(""))).toStrictEqual({ ok: true, text: `brief:${payload}` })
        const child = yield* pipe()
        yield* child.type(payload + " ".repeat(1024 * 1024 - new TextEncoder().encode(payload).length))
        yield* child.end
        expect(yield* child.exit, child.err()).toBe(0)
        expect(child.out().trim()).toBe(inline.out.join(""))
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "keeps -m literal and accepts a message object through --input",
    () =>
      Effect.gen(function* () {
        const { run } = yield* expert
        const value = '{"message":"plain"}'
        const literal = yield* run("ask", "-m", value)
        expect(yield* literal.exit).toBe(0)
        expect(literal.out).toStrictEqual([`brief:${value}`])
        const decoded = yield* run("ask", "--input", value)
        expect(yield* decoded.exit).toBe(0)
        expect(decoded.out).toStrictEqual(["brief:plain"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "rejects ambiguous or malformed input before loading definitions",
    () =>
      Effect.gen(function* () {
        const { at, fs, run } = yield* expert
        for (const flags of [
          [],
          ["--input", "-", "-m", "test"],
          ["--input", "[]"],
          ["--input", "private"],
          ["--input", '{"id":9007199254740992}'],
        ]) {
          const child = yield* run("ask", "--json", ...flags)
          expect(yield* child.exit).toBe(1)
          expect(JSON.parse(child.out.join(""))).toMatchObject({ ok: false, code: "invalid_input" })
          expect(child.out.join("") + child.err.join("")).not.toContain("private")
        }
        expect(yield* fs.exists(at("pid"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )

  it.live(
    "stops reading an open pipe at the byte limit or deadline",
    () =>
      Effect.gen(function* () {
        const { pipe, at, fs } = yield* expert
        const oversized = yield* pipe()
        yield* oversized.type(`${" ".repeat(1024 * 1024)}{`)
        expect(yield* oversized.exit).toBe(1)
        expect(JSON.parse(oversized.out())).toMatchObject({
          ok: false,
          code: "invalid_input",
          message: expect.stringContaining("1 MiB"),
        })
        const pending = yield* pipe("--timeout", "0.1")
        expect(yield* pending.exit).toBe(1)
        expect(JSON.parse(pending.out())).toMatchObject({ ok: false, code: "timeout" })
        expect(yield* fs.exists(at("pid"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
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
    "screens host configuration errors before starting a worker",
    () =>
      Effect.gen(function* () {
        const { at, fs, command, run, write } = yield* expert
        const missing = yield* run("ask", "-m", "test", "--workspace", at("missing"), "--json")
        expect(yield* missing.exit).toBe(1)
        expect(JSON.parse(missing.out.join(""))).toMatchObject({
          ok: false,
          code: "invalid_config",
          message: expect.stringContaining("workspace"),
        })
        yield* write("operator.toml", '[tools.ask]\nproject = "private-relative-path"')
        const broken = yield* command("tools", "describe", "ask", "--json")
        expect(yield* broken.exit).toBe(1)
        expect(JSON.parse(broken.out.join(""))).toMatchObject({
          ok: false,
          code: "invalid_config",
          message: expect.stringContaining("tools.ask"),
        })
        expect(broken.out.join("") + broken.err.join("")).not.toContain("private-relative-path")
        expect(yield* fs.exists(at("pid"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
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
          const { at, run, write } = yield* registered
          yield* write(
            "agents/agents/expert.ts",
            `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(at("blocked"))}, String(process.pid))
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)`,
          )
          const child = yield* run("ask", "-m", "test", "--json", "--timeout", stop === "timeout" ? "5" : "15")
          const pid = yield* pidIn("worker inside definition", at("blocked"))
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
