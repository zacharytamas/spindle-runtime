import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive, processAlive } from "#platform"
import { shell, spindleWith } from "#runtime/test/cli/chat-process.ts"
import { mcpClient } from "#runtime/test/cli/mcp-client.ts"
import { linesOf, spindle, until } from "#runtime/test/cli/processes.ts"
import { project } from "#runtime/test/registry/typegen-fixture.ts"

const fixture = Effect.gen(function* () {
  const files = yield* project
  const { at, write, root } = files
  const env = { SPINDLE_CONFIG: at("operator.toml") }
  const registration = (name: string) => `[tools.${name}]
project = ${JSON.stringify(root)}
agent = "${name}"
config_id = "example.expert"
completion = "reply"`
  yield* write(
    "operator.toml",
    `${registration("lookup")}
input = "structured"
description = "Lookup"

${registration("ask")}`,
  )
  const settings = (format: string) => write("work/agents.toml", `[agents."example.expert"]\nformat = "${format}"`)
  yield* settings("brief")
  for (const name of ["ask", "lookup"]) {
    yield* write(
      `agents/agents/${name}.ts`,
      `process.stdout.write("noise")
process.stderr.write("private diagnostics")
export default { name:"${name}", toolDescription:"Ask", sideA:{prompt:"${name}"}, sideB:{human:true} }`,
    )
    const input = name === "lookup" ? "input: z.strictObject({ workspace: z.string(), limit: z.number() })" : ""
    yield* write(
      `agents/prompts/${name}.ts`,
      `import {z} from "zod"
export default {
  name:"${name}", model:"echo", toolDescription:"Prompt", includeChat:true,
  requiredSchema:z.object({ workspace:z.string(), config:z.object({format:z.string()}), ${input} }),
  prompt:[{type:"env",property:"config"}]
}`,
    )
  }
  yield* write(
    "agents/models/echo.ts",
    `import {appendFileSync, writeFileSync} from "node:fs"
export default {name:"echo",model:"echo",provider:()=>({
  name:"test", specificationVersion:"1",
  async generate() { throw new Error("stream only") },
  async stream({messages}) {
    const task = messages.at(-1).content
    appendFileSync(${JSON.stringify(at("requests"))},"x")
    if (task === "block") {
      writeFileSync(${JSON.stringify(at("blocked"))},String(process.pid))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000)
    }
    const delta = JSON.parse(messages[0].content).format + ":" + task
    return (async function* () {
      yield {type:"content-delta",delta}
      yield {type:"finish",finishReason:"stop",usage:{promptTokens:1,completionTokens:1,totalTokens:2}}
    })()
  }
})}`,
  )
  return { ...files, settings, env }
})

const session = Effect.fnUntraced(function* (timeout = "30") {
  const files = yield* fixture
  const { root, at, env } = files
  const child = yield* spindleWith(root, ["mcp", "--workspace", at("work"), "--timeout", timeout], env)
  const client = mcpClient(child)
  return { ...files, child, ...client, initialized: yield* client.initialize }
})

const batchSession = Effect.gen(function* () {
  const files = yield* fixture
  const { root, at, env } = files
  const child = yield* spindleWith(root, ["mcp", "--workspace", at("work")], env)
  const client = mcpClient(child)
  yield* client.send(
    "initialize",
    { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    1,
  )
  const initialized = yield* client.response(1)
  const readFrame = Effect.fnUntraced(function* (index: number) {
    yield* until(
      `MCP line ${index}`,
      Effect.sync(() => linesOf(child.out()).length > index),
    )
    return JSON.parse(linesOf(child.out())[index] ?? "")
  })
  return { ...files, child, ...client, initialized, readFrame }
})

const ping = { jsonrpc: "2.0", method: "ping", id: "ping" }

describe("spindle mcp", () => {
  it.live(
    "waits for the initialized notification before admitting tools",
    () =>
      Effect.gen(function* () {
        const { root, at, env, fs } = yield* fixture
        const child = yield* spindleWith(root, ["mcp", "--workspace", at("work")], env)
        const { send, response, call } = mcpClient(child)
        yield* send("notifications/initialized", {})
        yield* send("tools/list", {}, 0)
        expect((yield* response(0)).error.code).toBe(-32_600)
        yield* send(
          "initialize",
          { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
          1,
        )
        expect((yield* response(1)).result.protocolVersion).toBe("2025-06-18")
        yield* call(2, "ask", { message: "too soon" })
        expect((yield* response(2)).error.code).toBe(-32_600)
        expect(yield* fs.exists(at("requests"))).toBe(false)
        yield* send("notifications/initialized", {})
        yield* send("tools/call", { name: "ask", arguments: { message: "no request ID" } })
        yield* call(3, "ask", { message: "ready" })
        expect((yield* response(3)).result.content[0].text).toBe("brief:ready")
        yield* child.end
        expect(yield* child.exit).toBe(0)
        expect(yield* fs.readFileString(at("requests"))).toBe("x")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live(
    "answers malformed input and handles negotiated batches without admitting early or ID-less calls",
    () =>
      Effect.gen(function* () {
        const { child, initialized, readFrame, at, fs } = yield* batchSession
        expect(initialized.result.protocolVersion).toBe("2025-03-26")
        const request = {
          jsonrpc: "2.0",
          method: "tools/call",
          params: { name: "ask", arguments: { message: "batch" } },
        }
        yield* child.type(`${JSON.stringify([{ ...request, id: 2 }, ping])}\n`)
        expect(yield* readFrame(1)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: 2, error: expect.objectContaining({ code: -32_600 }) }),
            expect.objectContaining({ id: "ping", result: {} }),
          ]),
        )
        yield* child.type(`${JSON.stringify([{ jsonrpc: "2.0", method: "notifications/initialized" }, ping])}\n`)
        expect(yield* readFrame(2)).toMatchObject([{ id: "ping", result: {} }])
        yield* child.type("{bad\n")
        expect(yield* readFrame(3)).toMatchObject({ id: null, error: { code: -32_700 } })
        yield* child.type('{"jsonrpc":"2.0","method":42,"id":4}\n')
        expect(yield* readFrame(4)).toMatchObject({ id: null, error: { code: -32_600 } })
        yield* child.type('{"jsonrpc":"2.0","result":{},"id":"client"}\n')
        yield* child.type(
          `${JSON.stringify([request, { ...request, id: 5 }, { jsonrpc: "2.0", method: "tools/list", id: 6 }])}\n`,
        )
        const batch = yield* readFrame(5)
        expect(batch).toHaveLength(2)
        expect(batch).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: 5, result: { content: [{ type: "text", text: "brief:batch" }] } }),
            expect.objectContaining({
              id: 6,
              result: {
                tools: [expect.objectContaining({ name: "ask" }), expect.objectContaining({ name: "lookup" })],
              },
            }),
          ]),
        )
        yield* child.end
        expect(yield* child.exit).toBe(0)
        expect(yield* fs.readFileString(at("requests"))).toBe("x")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live(
    "preserves ping and cancellation alongside invalid batch members",
    () =>
      Effect.gen(function* () {
        const { child, readFrame, at, fs, send, call, response } = yield* batchSession
        yield* send("notifications/initialized", {})
        const invalid = { jsonrpc: "2.0", id: null, error: { code: -32_600, message: "Invalid Request" } }
        yield* child.type(`${JSON.stringify([1, ping])}\n`)
        const mixed = yield* readFrame(1)
        expect(mixed).toHaveLength(2)
        expect(mixed).toEqual(expect.arrayContaining([invalid, { jsonrpc: "2.0", id: "ping", result: {} }]))
        yield* child.type("[1,2,3]\n")
        expect(yield* readFrame(2)).toStrictEqual([invalid, invalid, invalid])
        yield* call(7, "ask", { message: "block" })
        yield* until("blocked worker", fs.exists(at("blocked")))
        const pid = Number(yield* fs.readFileString(at("blocked")))
        const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } }
        yield* child.type(`${JSON.stringify([null, cancel, { method: 42 }])}\n`)
        expect(yield* readFrame(3)).toStrictEqual([invalid, invalid])
        yield* until(
          "cancelled worker exit",
          Effect.map(processAlive(pid), (alive) => !alive),
        )
        yield* send("ping", {}, 8)
        expect((yield* response(8)).result).toStrictEqual({})
        yield* child.end
        expect(yield* child.exit).toBe(0)
        expect(linesOf(child.out()).map((line) => JSON.parse(line).id)).not.toContain(7)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live(
    "publishes the CLI schemas, keeps operator bindings and refreshes workspace settings per call",
    () =>
      Effect.gen(function* () {
        const { at, root, env, fs, write, settings, child, initialized, send, response, call } = yield* session()
        expect(initialized.result).toMatchObject({ capabilities: { tools: {} }, serverInfo: { name: "spindle" } })
        const cli = yield* spindle(root, ["tools", "describe", "lookup", "--json"], { env })
        expect(yield* cli.exit).toBe(0)
        yield* write("operator.toml", "[broken")
        yield* write("work/agents.toml", "[broken")
        yield* send("tools/list", {}, 2)
        expect((yield* response(2)).result.tools).toStrictEqual([
          {
            name: "ask",
            description: "Ask",
            inputSchema: {
              type: "object",
              properties: { message: { type: "string", pattern: "\\S" } },
              additionalProperties: false,
              required: ["message"],
            },
          },
          JSON.parse(cli.out.join("")),
        ])
        expect(yield* fs.exists(at("requests"))).toBe(false)
        yield* settings("brief")
        yield* call(3, "ask", { message: "  question " })
        expect((yield* response(3)).result).toStrictEqual({ content: [{ type: "text", text: "brief:  question " }] })
        yield* settings("detailed")
        const task = { workspace: "caller data", limit: 0 }
        yield* call(4, "lookup", task)
        expect((yield* response(4)).result).toStrictEqual({
          content: [{ type: "text", text: `detailed:${JSON.stringify(task)}` }],
        })
        yield* fs.rename(at("work"), at("previous"))
        yield* settings("replacement")
        yield* call(5, "ask", { message: "try" })
        expect((yield* response(5)).result).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining("invalid_config") }],
        })
        expect(yield* fs.readFileString(at("requests"))).toBe("xx")
        yield* child.end
        expect(yield* child.exit).toBe(0)
        expect(child.err()).toBe("")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    35_000,
  )

  it.live(
    "keeps spindle_answer available as an ordinary alias on a legacy server",
    () =>
      Effect.gen(function* () {
        const { root, at, env, write } = yield* fixture
        yield* write(
          "operator.toml",
          `[tools.spindle_answer]
project = ${JSON.stringify(root)}
agent = "ask"
config_id = "example.expert"
completion = "reply"`,
        )
        const child = yield* spindleWith(root, ["mcp", "--workspace", at("work")], env)
        const { initialize, call, response } = mcpClient(child)
        yield* initialize
        yield* call(2, "spindle_answer", { message: "legacy" })
        expect((yield* response(2)).result).toStrictEqual({ content: [{ type: "text", text: "brief:legacy" }] })
        yield* child.end
        expect(yield* child.exit).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live(
    "fails discovery with the alias when a registration cannot supply a schema",
    () =>
      Effect.gen(function* () {
        const { write, send, response, child } = yield* session()
        yield* write(
          "agents/prompts/lookup.ts",
          'export default {name:"lookup",model:"echo",toolDescription:"Lookup",prompt:"private"}',
        )
        yield* send("tools/list", {}, 2)
        const { error } = yield* response(2)
        expect(error).toMatchObject({
          code: -32_603,
          message: expect.stringContaining("spindle tools describe lookup"),
        })
        yield* child.end
        expect(yield* child.exit).toBe(0)
        expect(child.out() + child.err()).not.toContain("private")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  it.live(
    "distinguishes unknown tools from screened argument errors and never calls the provider",
    () =>
      Effect.gen(function* () {
        const { at, fs, call, response, child } = yield* session()
        yield* call(2, "unknown", {})
        expect((yield* response(2)).error.code).toBe(-32_602)
        yield* call(3, "lookup", { workspace: "task", limit: "private" })
        expect((yield* response(3)).result).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining("invalid_input") }],
        })
        yield* call(4, "ask", { message: "question", workspace: "private" })
        expect((yield* response(4)).result.isError).toBe(true)
        yield* call(5, "ask", { message: "x".repeat(1024 * 1024) })
        expect((yield* response(5)).result).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining("1 MiB") }],
        })
        yield* child.end
        expect(yield* child.exit).toBe(0)
        expect(child.out() + child.err()).not.toContain("private")
        expect(yield* fs.exists(at("requests"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    25_000,
  )

  it.live(
    "reaps a blocked worker when stdout closes with stdin still open",
    () =>
      Effect.gen(function* () {
        const { root, at, fs, env } = yield* fixture
        const child = yield* shell(
          root,
          '( "$@"; echo $? > "$SPINDLE_GATE_DIR/mcp-exit" ) | { IFS= read -r line; printf "%s\\n" "$line"; }',
          ["mcp", "--workspace", at("work")],
          env,
        )
        const { initialize, call, send } = mcpClient(child)
        yield* initialize
        yield* call(2, "ask", { message: "block" })
        yield* until("blocked worker", fs.exists(at("blocked")))
        const pid = Number(yield* fs.readFileString(at("blocked")))
        yield* send("ping", {}, 3)
        yield* child.exit
        expect(yield* fs.readFileString(at("mcp-exit"))).toBe("0\n")
        expect(yield* processAlive(pid)).toBe(false)
        expect(child.err()).toBe("")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  for (const stop of ["cancel", "EOF", "deadline"] as const) {
    it.live(
      `reaps a synchronously blocked worker on ${stop}`,
      () =>
        Effect.gen(function* () {
          const { at, fs, child, send, response, call } = yield* session(stop === "deadline" ? "5" : "30")
          yield* call(2, "ask", { message: "block" })
          yield* until("blocked worker", fs.exists(at("blocked")))
          const pid = Number(yield* fs.readFileString(at("blocked")))
          if (stop === "cancel") {
            yield* call(3, "ask", { message: "parallel" })
            expect((yield* response(3)).result.content[0].text).toBe("brief:parallel")
            expect(yield* processAlive(pid)).toBe(true)
            yield* send("notifications/cancelled", { requestId: 2 })
            yield* until(
              "cancelled worker exit",
              Effect.map(processAlive(pid), (alive) => !alive),
            )
            yield* send("ping", {}, 4)
            expect((yield* response(4)).result).toStrictEqual({})
          }
          if (stop === "deadline") {
            expect((yield* response(2)).result).toMatchObject({
              isError: true,
              content: [{ text: expect.stringContaining("timeout") }],
            })
          }
          yield* child.end
          expect(yield* child.exit).toBe(0)
          expect(yield* processAlive(pid)).toBe(false)
          if (stop !== "deadline") {
            expect(linesOf(child.out()).map((line) => JSON.parse(line).id)).not.toContain(2)
          }
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      25_000,
    )
  }
})
