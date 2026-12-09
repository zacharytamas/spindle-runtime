import { expect } from "@effect/vitest"
import { Effect } from "effect"
import { query, spawn, spindle, threadIn, until } from "#runtime/test/cli/processes.ts"
import type { Child, SpawnOptions } from "#runtime/test/cli/processes.ts"
import { endpointFixture as fixture } from "#runtime/test/server/app.ts"

const rawClient = decodeURIComponent(new URL("../../scripts/raw-http.ts", import.meta.url).pathname)

export interface Files {
  gate: string
  db: string
  at: (file: string) => string
}
export const seed = Effect.fn(function* ({ gate, db }: Files, agent = "assistant") {
  const cli = yield* spindle(gate, ["run", agent, "--dir", fixture, "--db", db, "-m", "seed"])
  expect(yield* cli.exit, cli.err.join("\n")).toBe(0)
  return yield* threadIn(cli)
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
