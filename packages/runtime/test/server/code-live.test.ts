import { describe, expect } from "@effect/vitest"
import { Effect, Fiber, FileSystem } from "effect"
import { z } from "zod"
import { SqliteLive } from "#platform"
import { conformanceModules, fixture } from "#runtime/test/cli/chat-process.ts"
import { exists, setupWithPrefix, spindle, until } from "#runtime/test/cli/processes.ts"
import type { Child } from "#runtime/test/cli/processes.ts"
import { credential } from "#runtime/test/server/app.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import { records, transcript } from "#runtime/test/server/live-frame-fixtures.ts"
import { shutdown } from "#runtime/test/server/live.ts"
import type { Files } from "#runtime/test/server/live.ts"
import { deleted, responseBody } from "#runtime/test/server/purge-fixtures.ts"
import type { Peer } from "#runtime/test/server/socket.ts"
import { frame, openStream, path, prefix, streamTest, withTicket } from "#runtime/test/server/stream-fixtures.ts"

const project = Effect.fn(function* (files: Files) {
  const fs = yield* FileSystem.FileSystem
  const root = files.at("project")
  for (const name of ["agents", "api", "prompts", "models", "tools"]) {
    yield* fs.makeDirectory(`${root}/agents/${name}`, { recursive: true })
  }
  yield* fs.symlink(conformanceModules, files.at("node_modules"))
  yield* fs.copy(`${fixture("queue")}/agents/models/gated.ts`, `${root}/agents/models/gated.ts`)
  yield* fs.writeFileString(
    `${root}/agents/agents/assistant.ts`,
    'export default {name:"assistant",sideA:{prompt:"assistant"},sideB:{human:true}}',
  )
  yield* fs.writeFileString(
    `${root}/agents/prompts/assistant.ts`,
    'export default {name:"assistant",toolDescription:"Calculate",prompt:"Use the tool.",model:"gated",includeChat:true,tools:["calculate","increment","hold"]}',
  )
  yield* fs.writeFileString(
    `${root}/agents/api/sandbox.ts`,
    `import { writeFileSync } from "node:fs"
     import { defineThreadEndpoint } from "@standardagents/spec"
     const mark = (name, value = "") => writeFileSync(${JSON.stringify(files.gate)} + "/" + name, value)
     export default defineThreadEndpoint(async (_req, state) => {
       const r = await state.runCode("entered(); while (true) {}", {
         globals: { entered: () => mark("endpoint-entered") },
       })
       mark("endpoint-settled", r.status)
       return Response.json({ status: r.status })
     })`,
  )
  const tools = {
    calculate: `const r = await state.runCode("export default 6 * 7")
      if (r.status !== "success") throw new Error(r.error?.message)
      await state.setValue("previous", r.result)
      return { status: "success", result: String(r.result) }`,
    increment: `const r = await state.runCode(
        "import { previous } from 'host'; const n: number = await previous(); export default n + 1",
        { language: "typescript", imports: { host: { previous: () => state.getValue("previous") } } })
      if (r.status !== "success") throw new Error(r.error?.message)
      return { status: "success", result: String(r.result) }`,
    hold: `const r = await state.runCode("entered(); while (true) {}", {
        globals: { entered: () => mark("entered") } })
      mark("settled", r.status)
      return { status: "success", result: r.status }`,
  }
  for (const [name, body] of Object.entries(tools)) {
    const marker =
      name === "hold"
        ? `import { writeFileSync } from "node:fs"
         const mark = (name, value = "") => writeFileSync(${JSON.stringify(files.gate)} + "/" + name, value)`
        : ""
    yield* fs.writeFileString(
      `${root}/agents/tools/${name}.ts`,
      `import { defineTool } from "@standardagents/spec"
       ${marker}
       export default defineTool({ description: "${name}", execute: async (state) => { ${body} } })`,
    )
  }
  return root
})

const address = Effect.fn(function* (cli: Child) {
  const exited = yield* Effect.forkScoped(cli.exit)
  const listening = "spindle: listening "
  const line = () => cli.err.find((text) => text.startsWith(listening))
  yield* until(
    "serve to listen",
    Effect.sync(() => line() !== undefined || exited.pollUnsafe() !== undefined),
  )
  const url = line()?.slice(listening.length)
  expect.assert(url, cli.err.join("\n"))
  return url
})

const readTurn = Effect.fn(function* (peer: Peer, messageId: string, value: string) {
  const messages = records(yield* transcript(peer, messageId)).map((event) => event.data)
  expect(messages).toContainEqual(expect.objectContaining({ role: "tool", status: "completed", content: value }))
  expect(messages).toContainEqual(expect.objectContaining({ role: "assistant", status: "completed", content: "done" }))
})

const acknowledgeClose = Effect.fn(function* (peer: Peer) {
  let event = yield* peer.next()
  while (event.op === "frame" && event.opcode === 1) {
    event = yield* peer.next()
  }
  expect(event).toMatchObject({ op: "frame", opcode: 8, code: 1000 })
  yield* peer.write(frame(8, String.fromCodePoint(3, 232)))
  expect(yield* peer.next()).toMatchObject({ op: "closed" })
})

const conversation = Effect.fn(function* (files: Files, cli: Child) {
  const url = yield* address(cli)
  const { headers } = yield* credential.pipe(Effect.provide(SqliteLive({ filename: files.db })))
  const request = (target: string, init?: RequestInit) =>
    Effect.promise((signal) => fetch(`${url}${prefix}/${target}`, { headers, ...init, signal }))
  const post = (target: string, data: unknown) => request(target, writeBody("POST", data, headers))
  const created = yield* responseBody(yield* post("threads", { agent_id: "assistant" }), 200)
  const { threadId } = z.object({ threadId: z.string() }).parse(created)
  const pathname = path(threadId)
  const issued = yield* responseBody(yield* post("auth/websocket-ticket", { pathname }), 200)
  const { ticket } = z.object({ ticket: z.string() }).parse(issued)
  const peer = yield* openStream(Number(new URL(url).port), `${withTicket(ticket, pathname)}&includeSilent=true`)
  expect(yield* nextFrame(peer, "initial snapshot")).toMatchObject({
    type: "thread_status",
    status: { state: "idle" },
  })
  const thread = `threads/${threadId}`
  const send = (name: string) =>
    post(`${thread}/messages`, {
      role: "user",
      content: `call:${JSON.stringify([{ name, arguments: {} }])}`,
    }).pipe(Effect.flatMap(receipt))

  yield* readTurn(peer, yield* send("calculate"), "42")
  yield* readTurn(peer, yield* send("increment"), "43")
  yield* send("hold")
  yield* until("entry into the third sandbox", exists(files.at("entered")))
  const close = yield* Effect.forkScoped(acknowledgeClose(peer))
  yield* deleted(yield* request(thread, { method: "DELETE" }).pipe(Effect.timeout("4 seconds")), [threadId])
  yield* Fiber.join(close)
  const fs = yield* FileSystem.FileSystem
  expect(yield* fs.readFileString(files.at("settled"))).toBe("terminated")
  yield* responseBody(yield* request(thread), 404)
})

const untilIdle = Effect.fn(function* (peer: Peer) {
  while (true) {
    const parsed = yield* nextFrame(peer, "idle thread status")
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "type" in parsed &&
      parsed.type === "thread_status" &&
      "status" in parsed &&
      typeof parsed.status === "object" &&
      parsed.status !== null &&
      "state" in parsed.status &&
      parsed.status.state === "idle"
    ) {
      return parsed
    }
  }
})

const stopAndDisconnect = Effect.fn(function* (files: Files, cli: Child) {
  const url = yield* address(cli)
  const { headers } = yield* credential.pipe(Effect.provide(SqliteLive({ filename: files.db })))
  const request = (target: string, init?: RequestInit) =>
    Effect.promise((signal) => fetch(`${url}${prefix}/${target}`, { headers, ...init, signal }))
  const post = (target: string, data: unknown) => request(target, writeBody("POST", data, headers))
  const created = yield* responseBody(yield* post("threads", { agent_id: "assistant" }), 200)
  const { threadId } = z.object({ threadId: z.string() }).parse(created)
  const pathname = path(threadId)
  const issued = yield* responseBody(yield* post("auth/websocket-ticket", { pathname }), 200)
  const { ticket } = z.object({ ticket: z.string() }).parse(issued)
  const peer = yield* openStream(Number(new URL(url).port), `${withTicket(ticket, pathname)}&includeSilent=true`)
  expect(yield* nextFrame(peer, "initial snapshot")).toMatchObject({
    type: "thread_status",
    status: { state: "idle" },
  })
  const thread = `threads/${threadId}`
  yield* post(`${thread}/messages`, {
    role: "user",
    content: `call:${JSON.stringify([{ name: "hold", arguments: {} }])}`,
  }).pipe(Effect.flatMap(receipt))
  yield* until("entry into stopped sandbox", exists(files.at("entered")))
  const stopped = yield* responseBody(yield* request(`${thread}/stop`, { method: "POST" }), 200)
  expect(stopped).toEqual({ status: "stopped" })
  yield* until("settlement of stopped sandbox", exists(files.at("settled")))
  const fs = yield* FileSystem.FileSystem
  expect(yield* fs.readFileString(files.at("settled"))).toBe("terminated")
  expect(yield* untilIdle(peer)).toMatchObject({
    type: "thread_status",
    status: { state: "idle", reason: "aborted_by_user" },
  })
  const endpointCall = yield* Effect.forkScoped(request(`${thread}/sandbox`).pipe(Effect.ignore))
  yield* until("entry into endpoint sandbox", exists(files.at("endpoint-entered")))
  yield* Fiber.interrupt(endpointCall)
  yield* until("settlement of endpoint sandbox", exists(files.at("endpoint-settled")))
  expect(yield* fs.readFileString(files.at("endpoint-settled"))).toBe("terminated")
})

describe("spindle serve runCode", () => {
  streamTest(
    "streams two tool results and deletes the thread during the third sandbox",
    Effect.gen(function* () {
      const files = yield* setupWithPrefix("spindle-code-live-")
      const root = yield* project(files)
      const cli = yield* spindle(files.gate, ["serve", "--db", files.db, "--port", "0", "--prefix", prefix, root])
      let outcome
      try {
        outcome = yield* conversation(files, cli).pipe(Effect.scoped, Effect.timeout("20 seconds"), Effect.exit)
      } finally {
        yield* shutdown(cli, files.db).pipe(
          Effect.timeout("5 seconds"),
          Effect.onError(() => cli.signal("SIGKILL")),
        )
      }
      return yield* outcome
    }),
  )

  streamTest(
    "terminates sandboxes on POST /stop and on endpoint client disconnect",
    Effect.gen(function* () {
      const files = yield* setupWithPrefix("spindle-code-stop-")
      const root = yield* project(files)
      const cli = yield* spindle(files.gate, ["serve", "--db", files.db, "--port", "0", "--prefix", prefix, root])
      let outcome
      try {
        outcome = yield* stopAndDisconnect(files, cli).pipe(Effect.scoped, Effect.timeout("20 seconds"), Effect.exit)
      } finally {
        yield* shutdown(cli, files.db).pipe(
          Effect.timeout("5 seconds"),
          Effect.onError(() => cli.signal("SIGKILL")),
        )
      }
      return yield* outcome
    }),
  )
})
