import { expect } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { addKey } from "#runtime/store/keys.ts"
import { bindProject } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { query, spawn, spindle, until } from "#runtime/test/cli/processes.ts"
import type { Child, SpawnOptions } from "#runtime/test/cli/processes.ts"
import { endpointFixture as fixture } from "#runtime/test/server/app.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const rawClient = decodeURIComponent(new URL("../../scripts/raw-http.ts", import.meta.url).pathname)

export interface Files {
  gate: string
  db: string
  at: (file: string) => string
}
export const seed = Effect.fn(function* ({ db }: Files, agent = "assistant") {
  const canonical = yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(fixture))
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient
    yield* bindProject(sql, canonical)
    const thread = yield* ThreadStore.use((store) => store.createThread({ agentId: agent }))
    yield* sql`UPDATE threads SET initialized_at = 1 WHERE id = ${thread.id}`
    yield* appendMessages(thread.id, [
      { role: "user", content: "seed" },
      { role: "assistant", content: "ack: seed" },
    ])
    return thread.id
  }).pipe(Effect.provide(storeAt(db)))
})

export const addAdminKey = Effect.fn(function* ({ db }: Files, name = "operator") {
  const key = yield* SqlClient.use((sql) => addKey(sql, name, "admin")).pipe(Effect.provide(storeAt(db)))
  expect.assert(key)
  return key
})

export const listen = Effect.fn(function* ({ gate, db }: Files, flags: string[] = [], options?: SpawnOptions) {
  const cli = yield* spindle(gate, ["serve", "--db", db, "--port", "0", ...flags, fixture], options)
  const exited = yield* Effect.forkScoped(cli.exit)
  const address = () =>
    cli.err
      .map((line) => /^spindle: listening (?<url>http:\/\/127\.0\.0\.1:\d+)$/u.exec(line)?.groups?.url)
      .find(Boolean)
  yield* until(
    "the ephemeral listening address or process exit",
    Effect.sync(() => address() !== undefined || exited.pollUnsafe() !== undefined),
  )
  const url = address()
  expect.assert(url, cli.err.join("\n"))
  return {
    cli,
    url,
    call: (id: string, path: string, init?: RequestInit) =>
      Effect.promise(() => fetch(`${url}/threads/${id}/${path}`, init)),
  }
})

// Writes the requests on one connection at once and returns, as text, every byte the server sent until it closed it.
export const pipelined = Effect.fn(function* ({ gate }: Files, url: string, requests: readonly string[]) {
  const client = yield* spawn(gate, rawClient, [new URL(url).port, btoa(requests.join(""))])
  expect(yield* client.exit, client.err.join("\n")).toBe(0)
  return atob(client.out.join(""))
})

// Splits what pipelined returned into its responses, each with its status, its framing and its body as a binary string.
export const responses = (wire: string) => {
  const found: { status: string; length: string | null; chunked: boolean; body: string }[] = []
  let at = 0
  while (at < wire.length) {
    const end = wire.indexOf("\r\n\r\n", at)
    if (end === -1) {
      break
    }
    const [status = "", ...lines] = wire.slice(at, end).split("\r\n")
    const field = (name: string) =>
      lines.find((line) => line.toLowerCase().startsWith(`${name}:`))?.replace(/^[^:]*:\s*/u, "") ?? null
    const chunked = field("transfer-encoding") === "chunked"
    let body = ""
    at = end + 4
    if (chunked) {
      for (let size = 1; size > 0;) {
        const line = wire.indexOf("\r\n", at)
        size = Number.parseInt(wire.slice(at, line), 16)
        body += wire.slice(line + 2, line + 2 + size)
        at = line + 2 + size + 2
      }
    } else {
      body = wire.slice(at, at + Number(field("content-length") ?? 0))
      at += body.length
    }
    found.push({ status: status.split(" ")[1] ?? "", length: field("content-length"), chunked, body })
  }
  return found
}

// The M4 tests reach CLI threads, which have no owner, so an added key is an admin key (Client API decision 2).
export const keyCommand = (f: Files, action: "add" | "revoke", name = "operator") =>
  spindle(f.gate, ["key", action, name, ...(action === "add" ? ["--admin"] : []), "--db", f.db])
export const shutdown = Effect.fn(function* (cli: Child, db: string) {
  yield* cli.signal("SIGTERM")
  expect(yield* cli.exit, cli.err.join("\n")).toBe(0)
  expect(yield* query(db, "SELECT id FROM holders WHERE pid=?", [cli.pid])).toEqual([])
})
