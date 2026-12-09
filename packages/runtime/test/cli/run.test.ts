import { describe, expect, it } from "@effect/vitest"
import { Clock, ConfigProvider, Console, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Queue } from "effect"
import { Command } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import * as Statement from "effect/sql/Statement"
import { png } from "#conformance/fixtures/files/png.ts"
import { gate, project } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { Interrupts, PlatformLive, SqliteLive } from "#platform"
import { spindle } from "#runtime/cli/main.ts"
import { requestText, withProject } from "#runtime/cli/shared.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { settingsStores } from "#runtime/scripts/store-fixtures.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { query, until } from "#runtime/test/cli/processes.ts"
import { groupsAreContiguous } from "#runtime/test/execution/image-assertions.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"
import { sealedAt, suiteEnv } from "#runtime/test/store/env-rows.ts"

const invoke = (
  subcommand: "run" | "send",
  args: readonly string[],
  env: Record<string, string> = {},
  fixture = "step-loop",
  interrupts?: Parameters<typeof Interrupts.of>[0],
  onStderr?: (line: string) => void,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fixtures = yield* path.fromFileUrl(new URL("../../../conformance/fixtures/", import.meta.url))
    const project = path.resolve(fixtures, fixture)
    const out: string[] = []
    const err: string[] = []
    const capture = {
      ...globalThis.console,
      log: (...parts: readonly unknown[]) => out.push(parts.join(" ")),
      error: (...parts: readonly unknown[]) => {
        const line = parts.join(" ")
        err.push(line)
        onStderr?.(line)
      },
    }
    const argv = args.map((arg) => (arg.startsWith("@") ? path.join(project, "scripts", arg.slice(1)) : arg))
    const command = Command.runWith(spindle, { version: "test" })([subcommand, "--dir", project, ...argv]).pipe(
      Effect.provideService(Console.Console, capture),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ...suiteEnv, ...env }))),
    )
    const exit = yield* (interrupts ? command.pipe(Effect.provideService(Interrupts, interrupts)) : command).pipe(
      Effect.exit,
    )
    return { exit, out, err }
  }).pipe(Effect.provide(PlatformLive))

const run = (args: readonly string[], env: Record<string, string> = {}, fixture = "step-loop") =>
  invoke("run", args, env, fixture)

const storedMessages = (filename: string, err: readonly string[]) =>
  Effect.gen(function* () {
    const threadId = err.join("\n").match(/thread (?<id>[0-9a-f-]{36})/u)?.groups?.id ?? ""
    const store = yield* MessageStore
    return (yield* store.getMessages(threadId, { order: "asc", includeSilent: true })).messages
  }).pipe(Effect.provide(Layer.provide(settingsStores(filename), SqliteLive({ filename }))))

const billingThread = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-cli-handoff-" })
  const files = {
    "agents/models/plain.ts":
      'export default { name: "plain", provider: () => { throw new Error("unused") }, model: "x" }',
    "agents/agents/source.ts": 'export default { name: "source", sideA: { prompt: "router" }, sideB: { human: true } }',
    "agents/prompts/router.ts":
      'export default { name: "router", model: "plain", toolDescription: "Route", prompt: "Route requests.", tools: [{ name: "billing", env: { QUEUE: "billing-public" } }] }',
    "agents/agents/billing.ts":
      'export default { name: "billing", exposeAsTool: true, toolDescription: "Transfer to billing", sideA: { prompt: "worker" }, sideB: { human: true } }',
    "agents/prompts/worker.ts":
      'export default { name: "worker", model: "plain", toolDescription: "Handle billing", prompt: [{ type: "env", property: "QUEUE" }], env: { QUEUE: "owner-default" }, variables: [{ name: "QUEUE", type: "text", required: true, description: "Queue" }, { name: "REGION", type: "secret", required: false, description: "Region" }] }',
    "scripts/transfer.json": JSON.stringify({
      responses: [{ toolCalls: [{ name: "billing", arguments: {} }] }, { text: "Ready." }],
    }),
    "scripts/reply.json": JSON.stringify({ responses: [{ text: "Still here." }] }),
  }
  for (const [file, text] of Object.entries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
    yield* fs.writeFileString(path.join(root, file), text)
  }
  const db = path.join(root, "run.db")
  const first = yield* run(["source", "-m", "Transfer", "--script", "@transfer.json", "--db", db], {}, root)
  expect(Exit.isSuccess(first.exit), first.err.join("\n")).toBe(true)
  const id = first.err.join("\n").match(/thread (?<id>[0-9a-f-]{36})/u)?.groups?.id ?? ""
  expect(id).not.toBe("")
  return { root, db, id }
})

// Server rule 23: a database belongs to one project, so the edit changes the project in place. The router moves to a
// new file, because this process has already imported the old one.
const editBillingEntry = (root: string, tools: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.remove(path.join(root, "agents/prompts/router.ts"))
    yield* fs.writeFileString(
      path.join(root, "agents/prompts/router-edited.ts"),
      `export default { name: "router", model: "plain", toolDescription: "Route", prompt: "Route requests.", tools: ${JSON.stringify(tools)} }`,
    )
    return root
  })

describe("spindle run", () => {
  it.effect("prints the assistant text of a scripted reply and exits 0", () =>
    Effect.gen(function* () {
      const { exit, out, err } = yield* run(["assistant", "-m", "hello", "--script", "@text-reply.json"])
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(out).toStrictEqual(["Hello! How can I help?"])
      expect(err[0]).toMatch(/^spindle: idle \(stop_on_response\) after 1 step, thread /u)
    }),
  )

  it.effect("prints the seven phases of a step in order with --trace", () =>
    Effect.gen(function* () {
      const { out } = yield* run(["assistant", "-m", "hello", "--script", "@text-reply.json", "--trace"])
      const lines = out.filter((line) => line.startsWith("step 1 ")).map((line) => line.split(/[\s,]+/u))
      const phases = lines.map((words) => words[2]).filter((phase, index, all) => phase !== all[index - 1])
      expect(phases).toStrictEqual([
        "drain",
        "assemble",
        "call",
        "persist-response",
        "tools",
        "persist-results",
        "stop",
      ])
      expect(lines.filter((words) => words[2] === "assemble").map((words) => words[3])).toStrictEqual([
        "interpolate",
        "after_system_message",
        "snapshot",
        "filter_messages",
        "transform",
        "prefilter_llm_history",
        "dispatch",
      ])
    }),
  )

  it.effect("runs a hook from an installed package only for the agent whose list names it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" })
      const stamps = (agent: string, db: string) =>
        Effect.gen(function* () {
          const { exit, err } = yield* run([agent, "-m", "hi", "--script", "@text-reply.json", "--db", db], {}, "hooks")
          expect(Exit.isSuccess(exit)).toBe(true)
          return (yield* storedMessages(db, err)).map((message) => [message.role, message.metadata?.loud ?? null])
        })
      expect(yield* stamps("plain", path.join(dir, "plain.db"))).toStrictEqual([
        ["user", null],
        ["assistant", null],
      ])
      expect(yield* stamps("standardagent-loud/loud", path.join(dir, "loud.db"))).toStrictEqual([
        ["user", true],
        ["assistant", true],
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.live("goes on after --hook-timeout and prints the hook's id on standard error without the message", () =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis
      const { exit, out, err } = yield* run(
        ["stuck", "-m", "private words", "--script", "@text-reply.json", "--hook-timeout", "0.2"],
        {},
        "hooks",
      )
      expect(Exit.isSuccess(exit)).toBe(true)
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(5000)
      expect(out).toStrictEqual(["Hello! How can I help?"])
      expect(err[0]).toBe(
        "spindle: Hook never_settles (filter_messages, once per context assembly, on the history snapshot) did not settle within 200ms. Spindle kept the history the hook was given. Its ThreadState refuses every later call, and Spindle cannot undo what it does after this point by other means.",
      )
      expect(err.join("\n")).not.toContain("private words")
      const zero = yield* run(["stuck", "-m", "hi", "--script", "@text-reply.json", "--hook-timeout", "0"], {}, "hooks")
      expect(Exit.isFailure(zero.exit)).toBe(true)
      // M4-3b fix round 3: every duration flag refuses through the same flag check, which prints its own error block.
      expect(zero.err.join("\n")).toContain(
        'Invalid value for flag --hook-timeout: "0". Expected: --hook-timeout takes a number of seconds from 0.001 to 9007199254740',
      )
    }),
  )

  it.effect("stores the user message and the reply in the database that --db names", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const db = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" }), "run.db")
      const { exit, err } = yield* run(["assistant", "-m", "save blue", "--script", "@two-tools.json", "--db", db])
      expect(Exit.isSuccess(exit)).toBe(true)
      const messages = yield* storedMessages(db, err)
      expect(messages.map((m) => [m.role, m.role === "tool" ? m.tool_call_id : m.content])).toStrictEqual([
        ["user", "save blue"],
        ["assistant", "I will save the note and read it back."],
        ["tool", "call_1"],
        ["tool", "call_2"],
        ["assistant", "The note says the color is blue."],
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("names the path and the cause when the --db file cannot be opened", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" })
      const notDb = path.join(dir, "notes.txt")
      yield* fs.writeFileString(notDb, "this is not a SQLite database, it is a plain text file of some length")
      const missing = path.join(dir, "no", "such", "x.db")
      const errors: (string | undefined)[] = []
      for (const db of [missing, dir, notDb]) {
        const { exit, err } = yield* run(["assistant", "-m", "hi", "--script", "@text-reply.json", "--db", db])
        expect(Exit.isFailure(exit)).toBe(true)
        errors.push(err.at(-1))
      }
      expect(errors).toStrictEqual([
        `spindle: cannot open the database ${missing}: the directory ${path.dirname(missing)} does not exist`,
        `spindle: cannot open the database ${dir}: it is a directory`,
        `spindle: cannot open the database ${notDb}: file is not a database`,
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("redacts another agent's instance credential before printing a setup error", () =>
    Effect.gen(function* () {
      const token = "other-agent-setup-token"
      const { err } = yield* run(["assistant", "-m", "hi", "--script", `@${token}.json`], { REGION_HINT: token })
      expect(err.join("\n")).toContain("[redacted].json")
      expect(err.join("\n")).not.toContain(token)
    }),
  )

  it.effect("learns the secret set before it prints a setup error about the database or the script", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" })
      const token = "SETUP-TOKEN-58"
      const db = path.join(dir, token, "x.db")
      const missingDb = yield* run(["leaky", "-m", "hi", "--script", "@reveal.json", "--db", db], {
        SHORT_TOKEN: token,
      })
      const script = path.join(dir, `${token}.json`)
      const missingScript = yield* run(["leaky", "-m", "hi", "--script", script], { SHORT_TOKEN: token })
      expect([missingDb.err, missingScript.err]).toStrictEqual([
        [
          `spindle: cannot open the database ${path.join(dir, "[redacted]", "x.db")}: the directory ${path.join(dir, "[redacted]")} does not exist`,
        ],
        [expect.stringMatching(/^spindle: cannot read the script .*\[redacted\]\.json/u)],
      ])
      for (const result of [missingDb, missingScript]) {
        expect([...result.out, ...result.err].join("\n")).not.toContain(token)
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("stops on a stop tool that the agent names with its package prefix", () =>
    Effect.gen(function* () {
      const { exit, out, err } = yield* run(
        ["standardagent-closer/closer", "-m", "go", "--script", "@stop.json", "--trace"],
        {},
        "packed-stop-tool",
      )
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(out.filter((line) => line.startsWith("step 1 stop") || line.startsWith("step 2"))).toStrictEqual([
        "step 1 stop             stop_tool",
      ])
      expect(err).toStrictEqual([expect.stringMatching(/^spindle: idle \(stop_tool\) after 1 step, thread /u)])
    }),
  )

  it.effect("redacts a secret that a model uses as an unknown tool name in the call and result labels", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" })
      const token = "vault_key_8812"
      const script = path.join(dir, "secret-name.json")
      yield* fs.writeFileString(
        script,
        JSON.stringify({ responses: [{ toolCalls: [{ name: token, arguments: {} }] }, { text: "done" }] }),
      )
      const db = path.join(dir, "run.db")
      const { exit, out, err } = yield* run(["leaky", "-m", "hi", "--script", script, "--db", db], {
        SHORT_TOKEN: token,
      })
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(out).toStrictEqual([
        "[tool call] [redacted] {}",
        "[tool result] [redacted] error: The model called [redacted], which prompt leaky does not offer. It offers reveal.",
        "done",
      ])
      expect([...out, ...err].join("\n")).not.toContain(token)
      const rows = yield* storedMessages(db, err)
      const [call] = JSON.parse(rows[1]?.tool_calls ?? "[]")
      expect(call.function.name).toBe(token)
      expect(rows[2]).toMatchObject({
        role: "tool",
        name: token,
        tool_call_id: call.id,
        content: "The model called [redacted], which prompt leaky does not offer. It offers reveal.",
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("prints the validator's diagnostic for an unused prompt whose tools are not an array", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" })
      const files = {
        "agents/models/plain.ts":
          'export default { name: "plain", provider: () => { throw new Error("unused") }, model: "x" }',
        "agents/prompts/main.ts":
          'export default { name: "main", toolDescription: "Main", model: "plain", prompt: "Hi." }',
        "agents/prompts/broken.ts":
          'export default { name: "broken", toolDescription: "Broken", model: "plain", prompt: "Hi.", tools: {} }',
        "agents/agents/main.ts": 'export default { name: "main", sideA: { prompt: "main" }, sideB: { human: true } }',
      }
      for (const [file, text] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
        yield* fs.writeFileString(path.join(root, file), text)
      }
      const { exit, out, err } = yield* run(["main", "-m", "hi"], {}, root)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(out).toStrictEqual([])
      expect(err).toStrictEqual([
        "prompt_tool_undefined agents/prompts/broken.ts:tools tools must be an array",
        `spindle: ${root} has 1 definition error`,
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("prints the validator's diagnostic for a throwing tool getter", () =>
    Effect.gen(function* () {
      const { exit, err } = yield* run(["main", "-m", "hi"], {}, "invalid/throwing-getter")
      expect(Exit.isFailure(exit)).toBe(true)
      expect(err).toContain(
        "definition_load_failed agents/tools/trap.ts The tool threw while Spindle checked it. The execute getter of trap throws",
      )
    }),
  )

  for (const [agent, tool] of [
    ["vision", "png_attachment"],
    ["vision_error", "error_image"],
  ] as const) {
    it.effect(`rule 32: spindle run ${agent} dumps the PNG byte count and hides its base64`, () =>
      Effect.gen(function* () {
        const { exit, out, err } = yield* run(
          [agent, "-m", "go", "--script", `@${tool}.json`, "--dump-requests"],
          {},
          "files",
        )
        expect(Exit.isSuccess(exit), err.join("\n")).toBe(true)
        const dumps = out.filter((line) => line.startsWith("{"))
        expect(dumps).toHaveLength(2)
        for (const dump of dumps) {
          groupsAreContiguous(JSON.parse(dump).messages)
        }
        const byteCount = atob(png.data).length
        expect(dumps[1]).toContain(`"data": "<${byteCount} bytes>"`)
        expect([...out, ...err].join("\n")).not.toMatch(/[A-Za-z0-9+/]{65}/u)
      }),
    )
  }

  it("rule 32: a dump prints every data URL payload as its decoded byte count", () => {
    const pdf = "JVBERi0xLjQ="
    const dump = requestText({
      model: "vision",
      messages: [
        {
          role: "user",
          content: [
            { type: "image", data: "data:image/png; base64,YWJj", mediaType: "image/png" },
            { type: "image", data: "data:image/svg+xml,%3Csvg%3E", mediaType: "image/svg+xml" },
            { type: "image_url", image_url: { url: "data:image/png;base64,%2Bw%3D%3D" } },
            { type: "file", data: `data:application/pdf;base64,${pdf}`, mediaType: "application/pdf" },
            { type: "file", data: pdf, mediaType: "application/pdf" },
          ],
        },
      ],
    })
    expect(JSON.parse(dump).messages[0].content).toStrictEqual([
      { type: "image", data: "data:image/png; base64,<3 bytes>", mediaType: "image/png" },
      { type: "image", data: "data:image/svg+xml,<5 bytes>", mediaType: "image/svg+xml" },
      { type: "image_url", image_url: { url: "data:image/png;base64,<1 bytes>" } },
      { type: "file", data: "data:application/pdf;base64,<8 bytes>", mediaType: "application/pdf" },
      { type: "file", data: "<8 bytes>", mediaType: "application/pdf" },
    ])
    for (const payload of ["YWJj", "%3Csvg%3E", "%2Bw%3D%3D", pdf]) {
      expect(dump).not.toContain(payload)
    }
  })

  it("rule 32: a dump reads a data URL as a URL parser does, past surrounding spaces and without its fragment", () => {
    const dump = requestText({
      model: "vision",
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: " data:image/svg+xml,%3Csvg%2F%3E" } },
            { type: "image_url", image_url: { url: "data:image/svg+xml,%3Csvg%2F%3E#icon" } },
            { type: "image", data: "\ndata:image/png;base64,YWJj#x ", mediaType: "image/png" },
            { type: "image", data: "data:image/png;base64#preview,YWJj", mediaType: "image/png" },
            { type: "image_url", image_url: { url: "da\nta:image/png;base\t64,c2Vu\r\nc2l0aXZl" } },
          ],
        },
      ],
    })
    expect(JSON.parse(dump).messages[0].content).toStrictEqual([
      { type: "image_url", image_url: { url: "data:image/svg+xml,<6 bytes>" } },
      { type: "image_url", image_url: { url: "data:image/svg+xml,<6 bytes>" } },
      { type: "image", data: "data:image/png;base64,<3 bytes>", mediaType: "image/png" },
      { type: "image", data: "data:image/png;base64", mediaType: "image/png" },
      { type: "image_url", image_url: { url: "data:image/png;base64,<9 bytes>" } },
    ])
    for (const payload of ["%3Csvg", "YWJj", "c2Vu"]) {
      expect(dump).not.toContain(payload)
    }
  })

  it.effect("prints each request as JSON with --dump-requests, with no abort signal and every secret redacted", () =>
    Effect.gen(function* () {
      const { out } = yield* run(["quiet", "-m", "hi", "--script", "@no-tools.json", "--dump-requests"])
      const request = JSON.parse(out.slice(0, -1).join("\n"))
      expect(request).toMatchObject({ model: "claude-haiku-5-5", toolChoice: "none" })
      expect(request.tools.map((tool: { function: { name: string } }) => tool.function.name)).toStrictEqual([
        "write_note",
        "read_note",
      ])
      expect(request).not.toHaveProperty("signal")
    }),
  )

  it.effect("reports a missing provider variable, an unknown agent, and a bad script as one plain line each", () =>
    Effect.gen(function* () {
      const missing = yield* run(["assistant", "-m", "hi"])
      expect(Exit.isFailure(missing.exit)).toBe(true)
      expect(missing.err.at(-1)).toBe(
        "spindle: The provider of model lane needs SPINDLE_TEST_BASE_URL, which has no value",
      )
      const unknown = yield* run(["nobody", "-m", "hi", "--script", "@text-reply.json"])
      expect(unknown.err).toStrictEqual(["spindle: No agent named nobody is defined"])
      const script = yield* run(["assistant", "-m", "hi", "--script", "@missing.json"])
      expect(script.err).toHaveLength(1)
      expect(script.err[0]).toMatch(/^spindle: cannot read the script .*missing\.json/u)
      for (const result of [missing, unknown, script]) {
        expect(result.err.join("\n")).not.toMatch(/\n\s+at /u)
      }
    }),
  )

  it.effect("sends the API key slot to the endpoint and prints no line that holds it", () =>
    Effect.gen(function* () {
      const key = "sk-test-0123456789"
      const seen: (string | null)[] = []
      const events = [
        [
          { delta: { content: `echo ${key}` } },
          {
            delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_note", arguments: '{"key":"k"}' } }] },
          },
          { delta: {}, finish_reason: "tool_calls" },
        ],
        [{ delta: { content: "done" }, finish_reason: "stop" }],
      ]
      const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get("authorization"))
        const choices = events[seen.length - 1] ?? []
        const body = choices.map((choice) => `data: ${JSON.stringify({ choices: [choice] })}\n\n`).join("")
        return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      }
      const fake = Layer.succeed(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch)
      const { exit, out, err } = yield* run(["assistant", "-m", "hi", "--dump-requests", "--trace"], {
        SPINDLE_TEST_BASE_URL: "http://endpoint.test/v1",
        SPINDLE_TEST_API_KEY: key,
      }).pipe(Effect.provide(fake))
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(seen).toStrictEqual([`Bearer ${key}`, `Bearer ${key}`])
      expect(out).toContain("echo [redacted]")
      const dumps = out.join("\n").match(/^\{$[\s\S]*?^\}$/gmu) ?? []
      expect(dumps).toHaveLength(2)
      expect(JSON.parse(dumps[1] ?? "{}").messages[2]).toMatchObject({ role: "assistant", content: "echo [redacted]" })
      expect([...out, ...err].join("\n")).not.toContain(key)
    }),
  )

  it.effect("redacts a secret learned only by a thread creation hook", () =>
    Effect.gen(function* () {
      const { exit, out, err } = yield* run(
        ["creation_secret", "-m", "hi", "--script", "@text-reply.json"],
        { SPINDLE_CREATION_SECRET: "How can I help?" },
        "hooks",
      )
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(out).toStrictEqual(["Hello! [redacted]"])
      expect(err.join("\n")).not.toContain("How can I help?")
    }),
  )

  it.effect("redacts the endpoint key and an eight-code-point token from every printed line and the database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const db = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" }), "run.db")
      const secrets = { SPINDLE_TEST_API_KEY: "sk-test-9876543210", SHORT_TOKEN: "Q7z9K2mP" }
      const { exit, out, err } = yield* run(
        ["leaky", "-m", "hi", "--script", "@reveal.json", "--trace", "--dump-requests", "--db", db],
        secrets,
      )
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(out).toContain("[tool result] reveal success: key [redacted] token [redacted]")
      const rows = yield* storedMessages(db, err)
      expect(rows.map((m) => [m.role, m.name, m.tool_status, m.content])).toStrictEqual([
        ["user", null, null, "hi"],
        ["assistant", null, null, null],
        ["tool", "reveal", "success", "key [redacted] token [redacted]"],
        ["assistant", null, null, "done"],
      ])
      const files = (yield* fs.readDirectory(path.dirname(db))).map((name) => path.join(path.dirname(db), name))
      const stored = (yield* Effect.forEach(files, (file) => fs.readFile(file), { concurrency: 1 })).map((bytes) =>
        new TextDecoder().decode(bytes),
      )
      for (const secret of Object.values(secrets)) {
        for (const text of [...out, ...err, ...stored, JSON.stringify(rows)]) {
          expect(text).not.toContain(secret)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("redacts the instance value of a declared variable whose definition gives it a public default", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const db = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" }), "run.db")
      const hint = "inst-hint-4821"
      const { exit, out, err } = yield* run(
        ["shaded", "-m", "hi", "--script", "@recite.json", "--trace", "--dump-requests", "--db", db],
        { REGION_HINT: hint },
      )
      expect(Exit.isSuccess(exit)).toBe(true)
      const dumps = out.join("\n").match(/^\{$[\s\S]*?^\}$/gmu) ?? []
      expect(JSON.parse(dumps[0] ?? "{}").messages[0]).toStrictEqual({
        role: "system",
        content: "Region: public-region",
      })
      expect(out).toContain("[tool result] recite success: hint [redacted]")
      const rows = yield* storedMessages(db, err)
      expect(rows.filter((m) => m.role === "tool").map((m) => [m.tool_status, m.content])).toStrictEqual([
        ["success", "hint [redacted]"],
      ])
      expect([...out, ...err, JSON.stringify(rows)].join("\n")).not.toContain(hint)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("redacts an eight-code-point secret from every line it prints, the summary line included", () =>
    Effect.gen(function* () {
      const secrets = { SPINDLE_TEST_API_KEY: "sk-test-1357913579", SHORT_TOKEN: "response" }
      const { exit, out, err } = yield* run(
        ["leaky", "-m", "hi", "--script", "@reveal.json", "--trace", "--dump-requests"],
        secrets,
      )
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(err).toStrictEqual([
        expect.stringMatching(/^spindle: idle \(stop_on_\[redacted\]\) after 2 steps, thread /u),
      ])
      expect(out).toContain("[tool result] reveal success: key [redacted] token [redacted]")
      for (const line of [...out, ...err]) {
        for (const secret of Object.values(secrets)) {
          expect(line).not.toContain(secret)
        }
      }
    }),
  )

  it.effect("rule 21: does not substring-redact a secret shorter than 8 code points from printed output", () =>
    Effect.gen(function* () {
      const { exit, out, err } = yield* run(["leaky", "-m", "hi", "--script", "@reveal.json", "--trace"], {
        SPINDLE_TEST_API_KEY: "sk-test-1357913579",
        SHORT_TOKEN: "top",
      })
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(err).toStrictEqual([expect.stringMatching(/^spindle: idle \(stop_on_response\) after 2 steps, thread /u)])
      expect(out).toContain("[tool result] reveal success: key [redacted] token top")
      expect([...out, ...err].join("\n")).not.toContain("sk-test-1357913579")
    }),
  )

  it.effect("uses the handoff entry queue during spindle send", () =>
    Effect.gen(function* () {
      const { root, db, id } = yield* billingThread
      const sent = yield* invoke(
        "send",
        [id, "-m", "Again", "--script", "@reply.json", "--db", db, "--dump-requests"],
        {},
        root,
      )
      expect(Exit.isSuccess(sent.exit), sent.err.join("\n")).toBe(true)
      expect(sent.out.at(-1)).toBe("Still here.")
      expect(JSON.parse(sent.out.slice(0, -1).join("\n")).messages[0]).toStrictEqual({
        role: "system",
        content: "billing-public",
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rule 17: loads thread_env secrets from SQLite before printing during spindle send", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-cli-env-" })
      const db = path.join(dir, "run.db")
      const token = "thread-cli-secret-9988"

      const first = yield* run(["assistant", "-m", "hi", "--script", "@text-reply.json", "--db", db])
      expect(Exit.isSuccess(first.exit)).toBe(true)
      const threadId = first.err.join("\n").match(/thread (?<id>[0-9a-f-]{36})/u)?.groups?.id ?? ""
      expect(threadId).not.toBe("")

      // Persist an undeclared secret directly into thread_env on disk, then close the connection.
      yield* Effect.gen(function* () {
        const state = yield* stateAtRest(threadId)
        yield* Effect.promise(() => state.setEnv("THREAD_ONLY_SECRET", token))
      }).pipe(
        Effect.provide(
          Layer.merge(
            registryOf(project({ provider: new ScriptedProvider([]) })),
            Layer.provideMerge(supervisorLayer(), storeAt(db)),
          ),
        ),
      )

      // 1. A setup error before step 1 (missing script path containing the secret) must already redact it.
      const missingScript = path.join(dir, `${token}.json`)
      const preStep = yield* invoke("send", [threadId, "-m", "hi", "--script", missingScript, "--db", db])
      expect(Exit.isFailure(preStep.exit)).toBe(true)
      // M4-3b final check: a named thread's secrets are unknown when its flags are checked, so the error echoes no path.
      expect(preStep.err.join("\n")).toContain("cannot read the --script file")
      expect([...preStep.out, ...preStep.err].join("\n")).not.toContain(token)

      // 2. A printed reply echoing the persisted thread_env secret must redact it on stdout.
      const echoScript = path.join(dir, "echo.json")
      yield* fs.writeFileString(echoScript, JSON.stringify({ responses: [{ text: `reply ${token}` }] }))
      const sent = yield* invoke("send", [threadId, "-m", "again", "--script", echoScript, "--db", db])
      expect(Exit.isSuccess(sent.exit)).toBe(true)
      expect(sent.out).toStrictEqual(["reply [redacted]"])
      expect([...sent.out, ...sent.err].join("\n")).not.toContain(token)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("redacts a thread_env text row during spindle send when the thread owner's prompt declares it secret", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" })
      const files = {
        "agents/models/plain.ts":
          'export default { name: "plain", provider: () => { throw new Error("unused") }, model: "x" }',
        "agents/prompts/main.ts":
          'export default { name: "main", toolDescription: "Main", model: "plain", prompt: "Hi.", variables: [{ name: "REGION", type: "secret", required: false, description: "Region" }] }',
        "agents/agents/main.ts": 'export default { name: "main", sideA: { prompt: "main" }, sideB: { human: true } }',
      }
      for (const [file, text] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
        yield* fs.writeFileString(path.join(root, file), text)
      }
      const db = path.join(root, "run.db")
      const value = "eu-west-owner-7731"
      const reply = path.join(root, "reply.json")
      yield* fs.writeFileString(reply, JSON.stringify({ responses: [{ text: `reply ${value}` }] }))
      const first = yield* run(["main", "-m", "hi", "--script", reply, "--db", db], {}, root)
      expect(Exit.isSuccess(first.exit)).toBe(true)
      const threadId = first.err.join("\n").match(/thread (?<id>[0-9a-f-]{36})/u)?.groups?.id ?? ""
      yield* query(db, "INSERT INTO thread_env (thread_id, name, sealed, type) VALUES (?, 'REGION', ?, 'text')", [
        threadId,
        sealedAt(threadId, "REGION", value),
      ])

      const missing = path.join(root, `${value}.json`)
      const preStep = yield* invoke("send", [threadId, "-m", "hi", "--script", missing, "--db", db], {}, root)
      expect(Exit.isFailure(preStep.exit)).toBe(true)
      // M4-3b final check: a named thread's secrets are unknown when its flags are checked, so the error echoes no path.
      expect(preStep.err.join("\n")).toContain("cannot read the --script file")
      expect([...preStep.out, ...preStep.err].join("\n")).not.toContain(value)

      const sent = yield* invoke("send", [threadId, "-m", "again", "--script", reply, "--db", db], {}, root)
      expect(Exit.isSuccess(sent.exit)).toBe(true)
      expect(sent.out).toStrictEqual(["reply [redacted]"])
      expect([...sent.out, ...sent.err].join("\n")).not.toContain(value)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("uses the owner's queue when the handoff entry changes to a plain tool name", () =>
    Effect.gen(function* () {
      const { root, db, id } = yield* billingThread
      const path = yield* Path.Path
      const edited = yield* editBillingEntry(root, ["billing"])
      const sent = yield* invoke(
        "send",
        [id, "-m", "Again", "--script", path.join(root, "scripts/reply.json"), "--db", db, "--dump-requests"],
        {},
        edited,
      )
      expect(Exit.isSuccess(sent.exit), sent.err.join("\n")).toBe(true)
      expect(JSON.parse(sent.out.slice(0, -1).join("\n")).messages[0]).toStrictEqual({
        role: "system",
        content: "owner-default",
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("applies the owner's secret declarations after the handoff entry is removed", () =>
    Effect.gen(function* () {
      const { root, db, id } = yield* billingThread
      const sample = "synthetic-region"
      yield* query(db, "INSERT INTO thread_env (thread_id, name, sealed, type) VALUES (?, 'REGION', ?, 'text')", [
        id,
        sealedAt(id, "REGION", sample),
      ])
      const edited = yield* editBillingEntry(root, [])
      const masked = yield* withProject(edited, db, { thread: id }, Option.none(), [], 30, new Set(), (_, __, known) =>
        Effect.succeed(redactor(known.values)(sample) === "[redacted]"),
      )
      expect(masked, "expected the prepared redactor to return [redacted]").toBe(true)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("fails before any request when a prompt declares the endpoint key as a text variable", () =>
    Effect.gen(function* () {
      const key = "sk-test-2468024680"
      const { exit, out, err } = yield* run(["keyed", "-m", "hi", "--script", "@text-reply.json", "--dump-requests"], {
        SPINDLE_TEST_API_KEY: key,
      })
      expect(Exit.isFailure(exit)).toBe(true)
      expect(out).toStrictEqual([])
      expect(err.at(-1)).toBe(
        "spindle: Prompt keyed interpolates variable SPINDLE_TEST_API_KEY, which a declaration or the provider config marks secret. A system prompt never holds a secret.",
      )
      expect(err.join("\n")).not.toContain(key)
    }),
  )

  it.live("stores nothing from a stream cut off before its finish and runs none of its tool calls", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const db = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-run-" }), "run.db")
      const answers = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Saving.", tool_calls: [{ index: 0, id: "c1", function: { name: "write_note", arguments: '{"key":"k","value":"v"}' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Done." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      ]
      const fetch = async (_input: string | URL | Request, _init?: RequestInit) => new Response(answers.shift() ?? "")
      const { exit, err } = yield* run(["assistant", "-m", "save", "--db", db], {
        SPINDLE_TEST_BASE_URL: "http://endpoint.test/v1",
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch))
      expect(Exit.isSuccess(exit)).toBe(true)
      const messages = yield* storedMessages(db, err)
      expect(messages.map((m) => [m.role, m.content, m.tool_calls])).toStrictEqual([
        ["user", "save", null],
        ["assistant", "Done.", null],
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.live("retries a response whose body the transport times out after the headers arrived", () =>
    Effect.gen(function* () {
      let sends = 0
      const fetch = async (_input: string | URL | Request, _init?: RequestInit) => {
        sends += 1
        if (sends === 1) {
          return new Response(
            new ReadableStream({
              start: (controller) => controller.error(new DOMException("transport deadline", "TimeoutError")),
            }),
          )
        }
        const done = { choices: [{ delta: { content: "Done." }, finish_reason: "stop" }] }
        return new Response(`data: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`)
      }
      const { exit, out, err } = yield* run(["assistant", "-m", "hi", "--trace"], {
        SPINDLE_TEST_BASE_URL: "http://endpoint.test/v1",
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch))
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(sends).toBe(2)
      expect(out.filter((line) => line.startsWith("step 1 call "))).toStrictEqual([
        "step 1 call             spindle_test claude-haiku-5-5 attempt 1",
        "step 1 call             spindle_test claude-haiku-5-5 attempt 2",
      ])
      expect(err).toStrictEqual([expect.stringMatching(/^spindle: idle \(stop_on_response\) after 1 step, thread /u)])
    }),
  )

  it.effect("sends the reasoning text and details of an earlier response back through openaiCompatible", () =>
    Effect.gen(function* () {
      const details = [
        { type: "reasoning.text", text: "save first", signature: "sig-7", format: "anthropic-claude-v1" },
      ]
      const bodies: { messages: Record<string, unknown>[] }[] = []
      const answers = [
        {
          delta: {
            content: "Saving.",
            reasoning_content: "I should save.",
            reasoning_details: details,
            tool_calls: [
              { index: 0, id: "c1", function: { name: "write_note", arguments: '{"key":"k","value":"v"}' } },
            ],
          },
          finish_reason: "tool_calls",
        },
        { delta: { content: "Saved." }, finish_reason: "stop" },
      ]
      const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        const choice = answers[bodies.length - 1]
        return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`)
      }
      const { exit } = yield* run(["assistant", "-m", "save"], {
        SPINDLE_TEST_BASE_URL: "http://endpoint.test/v1",
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch))
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(bodies[1]?.messages[2]).toMatchObject({
        role: "assistant",
        content: "Saving.",
        reasoning_content: "I should save.",
        reasoning_details: details,
      })
    }),
  )

  it.effect("prints an HTTP 401 diagnostic without the key that the endpoint echoed", () =>
    Effect.gen(function* () {
      const key = "sk-test-5555555555"
      const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization")
        return Response.json({ error: { message: `Rejected ${auth} and fixture-default-key` } }, { status: 401 })
      }
      const { exit, out, err } = yield* run(["assistant", "-m", "hi"], {
        SPINDLE_TEST_BASE_URL: "http://endpoint.test/v1",
        SPINDLE_TEST_API_KEY: key,
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(err.at(-1)).toBe("spindle: The endpoint answered 401: Rejected Bearer [redacted] and [redacted]")
      expect([...out, ...err].join("\n")).not.toContain(key)
    }),
  )

  it.effect(
    "rules 9, 10, 12: keeps session_turns durable across spindle run and spindle send and resets for a new session",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const db = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-sides-" }), "sides.db")
        const first = yield* run(["capped", "-m", "m1", "--script", "@reply.json", "--db", db], {}, "sides")
        expect(Exit.isSuccess(first.exit)).toBe(true)
        expect(first.err.at(-1)).toMatch(/^spindle: idle \(stop_on_response\) after 1 step, thread /u)
        const threadId = first.err.join("\n").match(/thread (?<id>[0-9a-f-]{36})/u)?.groups?.id ?? ""
        const second = yield* invoke("send", [threadId, "-m", "m2", "--script", "@reply.json", "--db", db], {}, "sides")
        expect(Exit.isSuccess(second.exit)).toBe(true)
        expect(second.err.at(-1)).toMatch(/^spindle: idle \(max_session_turns\) after 1 step, thread /u)
        const third = yield* invoke("send", [threadId, "-m", "m3", "--script", "@reply.json", "--db", db], {}, "sides")
        expect(Exit.isSuccess(third.exit)).toBe(true)
        expect(third.err.at(-1)).toMatch(/^spindle: idle \(stop_on_response\) after 1 step, thread /u)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rules 1, 10, 32: runs a prompt x prompt agent through spindle run until max_session_turns", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const db = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-sides-" }), "pair.db")
      const result = yield* run(["pair", "-m", "start", "--script", "@pair.json", "--db", db], {}, "sides")
      expect(Exit.isSuccess(result.exit)).toBe(true)
      expect(result.err.at(-1)).toMatch(/^spindle: idle \(max_session_turns\) after 2 steps, thread /u)
      const messages = yield* storedMessages(db, result.err)
      expect(messages.map((m) => [m.role, m.content, m.prompt])).toStrictEqual([
        ["user", "start", null],
        ["assistant", "from A", "worker"],
        ["user", "from B", "reviewer"],
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.live("prints the still-queued notice when spindle send exits 0 after the active run stops without draining", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const db = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-sides-" }), "queued.db")
      const first = yield* run(["capped", "-m", "m1", "--script", "@reply.json", "--db", db], {}, "sides")
      expect(Exit.isSuccess(first.exit)).toBe(true)
      const threadId = first.err.join("\n").match(/thread (?<id>[0-9a-f-]{36})/u)?.groups?.id ?? ""

      const entered = gate()
      const release = gate()
      const stopping = gate()
      yield* Effect.addFinalizer(() => Effect.sync(release.release))
      const signals = yield* Queue.unbounded<undefined>()
      const interrupts = Interrupts.of({ listen: Effect.succeed(signals) })
      const fetch = async (_input: string | URL | Request, _init?: RequestInit) => {
        entered.release()
        await release.opened
        const choice = { delta: { content: "turn two" }, finish_reason: "stop" }
        return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`)
      }

      const second = yield* Effect.forkChild(
        invoke(
          "send",
          [threadId, "-m", "m2", "--db", db],
          { SPINDLE_TEST_BASE_URL: "http://endpoint.test/v1" },
          "sides",
          interrupts,
          (line) => {
            if (line.startsWith(`spindle: stopping thread ${threadId} after its current operation.`)) {
              stopping.release()
            }
          },
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch)),
      )
      yield* Effect.promise(() => entered.opened)

      const third = yield* Effect.forkChild(
        invoke("send", [threadId, "-m", "m3", "--script", "@reply.json", "--db", db], {}, "sides"),
      )

      const checkQueue = RunStore.use((store) => store.queueLength(threadId)).pipe(
        Effect.provide(Layer.provide(settingsStores(db), SqliteLive({ filename: db }))),
      )
      yield* until(
        "the third send to queue its message",
        Effect.map(checkQueue, (length) => length > 0),
      )

      yield* Queue.offer(signals, undefined)
      yield* Effect.promise(() => stopping.opened).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die(new Error("spindle send did not acknowledge the stop request")),
        }),
      )
      release.release()
      const secondResult = yield* Fiber.join(second)
      const thirdResult = yield* Fiber.join(third)

      expect(Exit.isSuccess(secondResult.exit)).toBe(true)
      // Server rules 22 and 23: the third send's entry wakes, and the stop holds it, so the stopped command reports it.
      expect(secondResult.err.slice(-2)).toStrictEqual([
        expect.stringMatching(/^spindle: idle \(aborted_by_user\) after 1 step, thread /u),
        "spindle: queued work remains on 1 thread(s). The tree stays held until the next send to it.",
      ])
      expect(Exit.isSuccess(thirdResult.exit)).toBe(true)
      expect(thirdResult.err).toContain(`spindle: idle (aborted_by_user), thread ${threadId}`)
      expect(thirdResult.err).toContain(
        "spindle: Your message is still queued and the next run of this thread will deliver it.",
      )
      expect(yield* checkQueue).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rules 19, 22, 26, decision 5: runs handler x human and handler x handler agents through spindle run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-handlers-" })
      const relayDb = path.join(dir, "relay.db")
      const okRun = yield* run(["relay", "-m", "reply", "--db", relayDb], {}, "handlers-crash")
      expect(Exit.isSuccess(okRun.exit), okRun.err.join(" | ")).toBe(true)
      expect(okRun.out).toStrictEqual(["handler-replied"])
      expect(okRun.err.at(-1)).toMatch(/^spindle: idle \(handler_idle\) after 0 steps, thread /u)

      const failRun = yield* run(["relay", "-m", "throw", "--db", path.join(dir, "fail.db")], {}, "handlers-crash")
      expect(Exit.isFailure(failRun.exit)).toBe(true)
      expect(
        failRun.err.some((line) => line.startsWith("spindle: failed (handler_error) after 0 steps, thread ")),
      ).toBe(true)

      const pairDb = path.join(dir, "pair.db")
      const pairRun = yield* run(["ping_pong", "-m", "go", "--db", pairDb], {}, "handlers-crash")
      expect(Exit.isSuccess(pairRun.exit)).toBe(true)
      expect(pairRun.err.at(-1)).toMatch(/^spindle: idle \(max_session_turns\) after 0 steps, thread /u)
      const stored = yield* storedMessages(pairDb, pairRun.err)
      expect(stored.map((m) => [m.role, m.content])).toStrictEqual([
        ["user", "go"],
        ["assistant", "a:go"],
        ["user", "b:a:go"],
        ["assistant", "a:b:a:go"],
      ])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})

describe("quality review, one open per command", () => {
  // Finding 7: a send to an existing thread reads its secrets, its owner and its binding through the database it opened
  // first, so the command runs the open path, which switches the file to WAL, once.
  it.effect("finding 7 an ordinary send to an existing thread opens its database once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const db = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "spindle-send-" }), "send.db")
      const first = yield* run(["assistant", "-m", "hello", "--script", "@text-reply.json", "--db", db])
      const threadId = first.err.join("\n").match(/thread (?<id>[0-9a-f-]{36})/u)?.groups?.id ?? ""
      let opens = 0
      const counting = (statement: Statement.Statement<unknown>) =>
        Effect.sync(() => {
          if (statement.compile()[0] === "PRAGMA journal_mode = WAL") {
            opens++
          }
          return statement
        })
      const sent = yield* invoke("send", [threadId, "-m", "again", "--script", "@text-reply.json", "--db", db]).pipe(
        Effect.provideService(Statement.CurrentTransformer, counting),
      )
      expect({ sent: Exit.isSuccess(sent.exit), opens }).toStrictEqual({ sent: true, opens: 1 })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})
