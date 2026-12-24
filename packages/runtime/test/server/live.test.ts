import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, FileSystem } from "effect"
import { PlatformLive } from "#platform"
import { exists, query, setup, touch, until } from "#runtime/test/cli/processes.ts"
import { anonymous, body, identified, json, unauthorized } from "#runtime/test/server/app.ts"
import { addAdminKey, keyCommand, listen, pipelined, responses, seed, shutdown } from "#runtime/test/server/live.ts"
import type { Files } from "#runtime/test/server/live.ts"

describe("spindle serve", () => {
  it.live(
    "adds a hash-only key, authenticates both routes and observes revocation on the next request",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files)
        const added = yield* keyCommand(files, "add")
        expect(yield* added.exit, added.err.join("\n")).toBe(0)
        expect(added.out).toHaveLength(1)
        const [key] = added.out
        expect.assert(key)
        const bytes = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))
        const hash = [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")
        expect(yield* query(files.db, "SELECT name,hash,revoked_at FROM api_keys")).toEqual([
          { name: "operator", hash, revoked_at: null },
        ])
        expect(JSON.stringify(yield* query(files.db, "SELECT * FROM api_keys"))).not.toContain(key)
        const headers = { authorization: `Bearer ${key}` }
        for (const [path, h, status, auth] of [
          ["private", {}, 401, unauthorized],
          ["private", headers, 200, identified],
          ["public", {}, 200, anonymous],
          ["public", headers, 200, identified],
        ] as const) {
          const r = yield* server.call(id, path, { headers: h })
          expect([r.status, yield* json(r)]).toStrictEqual([status, auth])
        }
        const revoked = yield* keyCommand(files, "revoke")
        expect(yield* revoked.exit, revoked.err.join("\n")).toBe(0)
        for (const [path, status, auth] of [
          ["private", 401, unauthorized],
          ["public", 200, anonymous],
        ] as const) {
          const r = yield* server.call(id, path, { headers })
          expect([r.status, yield* json(r)]).toStrictEqual([status, auth])
        }
        yield* shutdown(server.cli, files.db)
        expect(
          [...added.err, ...revoked.out, ...revoked.err, ...server.cli.out, ...server.cli.err].join("\n"),
        ).not.toContain(key)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

describe("serve flags", () => {
  it.live(
    "applies the host, prefix, byte cap and endpoint deadline from CLI flags",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files, [
          "--host",
          "127.0.0.1",
          "--prefix",
          "/mounted",
          "--max-body",
          "4",
          "--endpoint-timeout",
          "0.5",
        ])
        const call = (route: string, init?: RequestInit) =>
          Effect.promise(() => fetch(`${server.url}/mounted/threads/${id}/${route}`, init))
        expect((yield* server.call(id, "public")).status).toBe(404)
        expect((yield* call("input", { method: "POST", body: "1234" })).status).toBe(200)
        const over = yield* call("input", { method: "POST", body: "12345" })
        expect([over.status, yield* json(over)]).toStrictEqual([413, body("body_too_large", "Request body too large.")])
        const late = yield* call("fault/resolve")
        yield* touch(files.at("release"))
        expect([late.status, yield* json(late)]).toStrictEqual([504, body("endpoint_timeout", "Endpoint timed out.")])
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )

  // M4-3b fix round 2: 1.001 seconds is 1000.9999999999999 milliseconds in floating point, which no bigint deadline
  // takes. The flag rounds to whole milliseconds, so an ordinary request succeeds and a late one still meets the deadline.
  it.live(
    "accepts a fractional --endpoint-timeout, answers an ordinary request and applies the deadline",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files, ["--endpoint-timeout", "1.001", "--hook-timeout", "2.0005"])
        const r = yield* server.call(id, "public")
        expect([r.status, yield* json(r)]).toStrictEqual([200, anonymous])
        const late = yield* server.call(id, "fault/resolve")
        yield* touch(files.at("release"))
        expect([late.status, yield* json(late)]).toStrictEqual([504, body("endpoint_timeout", "Endpoint timed out.")])
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )
})

describe("serve --hook-timeout", () => {
  it.live(
    "limits the creation hook of a thread that a client creates",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const headers = { authorization: `Bearer ${yield* addAdminKey(files)}`, "content-type": "application/json" }
        // The hook's own default of 30 seconds is longer than the endpoint limit, which would answer 504.
        const server = yield* listen(files, ["--hook-timeout", "0.2", "--endpoint-timeout", "15"])
        const created = yield* Effect.promise(() =>
          fetch(`${server.url}/threads`, { method: "POST", headers, body: '{"agent_id":"slow_birth"}' }),
        )
        expect([created.status, yield* json(created)]).toMatchObject([200, { agent_id: "slow_birth" }])
        expect(server.cli.err.join("\n")).toContain("did not settle within 200ms")
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    40_000,
  )
})

// M4-3b fix round 2, F8: a handler and a controller each return the moment their direct tool settles. The tool's
// callback inherits the request's deadline, so its timer can settle the endpoint before the request's own timer runs.
describe("endpoint deadline on the listener", () => {
  it.live(
    "answers 504 to a handler and a controller that return as their direct tool reaches the deadline",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        yield* Effect.addFinalizer(() => Effect.ignore(touch(files.at("tool-release"))))
        const key = yield* addAdminKey(files)
        const headers = { authorization: `Bearer ${key}` }
        const server = yield* listen(files, ["--endpoint-timeout", "0.3"])
        const runState = () => query(files.db, "SELECT run_state FROM threads WHERE id=?", [id])
        for (const path of ["direct", "tool-status"]) {
          const r = yield* server.call(id, path, { headers })
          expect([path, r.status, yield* json(r)]).toStrictEqual([
            path,
            504,
            body("endpoint_timeout", "Endpoint timed out."),
          ])
          yield* until(
            "the claim to end",
            Effect.map(runState(), (rows) => rows[0]?.run_state === "idle"),
          )
        }
        expect(yield* exists(files.at("tool-release"))).toBe(false)
        yield* touch(files.at("tool-release"))
        yield* until("the tool to finish", exists(files.at("tool-done")))
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

// M4-3b fix round 1, F11: a declared length past Bun's default native limit, with one byte sent. The cap is four bytes,
// so the request app decides each request in rule 3's order with rule 5's fixed body, on Bun as on Node.
describe("body limit on the listener", () => {
  it.live(
    "answers a declared length past the native default in rule 3's order with the fixed bodies",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files, ["--max-body", "4"])
        const declared = (path: string) =>
          Effect.acquireUseRelease(
            Effect.sync(() => new AbortController()),
            (leave) =>
              Effect.promise(async () => {
                const r = await fetch(`${server.url}/threads/${id}/${path}`, {
                  method: "POST",
                  headers: { "content-length": String(128 * 1024 * 1024 + 1) },
                  body: new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1])) }),
                  duplex: "half",
                  signal: leave.signal,
                } as RequestInit)
                return [r.status, await r.json()]
              }),
            (leave) => Effect.sync(() => leave.abort()),
          )
        expect(yield* declared("private")).toStrictEqual([401, unauthorized])
        expect(yield* declared("input")).toStrictEqual([413, body("body_too_large", "Request body too large.")])
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

describe("client disconnect", () => {
  for (const mode of ["delayed", "admitted"] as const) {
    it.live(
      `disconnect aborts the request and fences its ${mode} write`,
      () =>
        Effect.gen(function* () {
          const files = yield* setup
          const id = yield* seed(files)
          const server = yield* listen(files)
          const controller = new AbortController()
          const fetchDone = fetch(`${server.url}/threads/${id}/disconnect/${mode}`, {
            signal: controller.signal,
          }).then(
            () => "response",
            () => "disconnected",
          )
          try {
            yield* until("the write barrier", exists(files.at(mode === "admitted" ? "admitted" : "entered")))
            controller.abort()
            expect(yield* Effect.promise(() => fetchDone)).toBe("disconnected")
            yield* until("the endpoint signal to abort", exists(files.at("aborted")))
          } finally {
            controller.abort()
            yield* touch(files.at("release"))
          }
          yield* until("the write promise to settle", exists(files.at("write-finished")))
          expect(yield* (yield* FileSystem.FileSystem).readFileString(files.at("write-finished"))).toBe("refused")
          if (mode === "admitted") {
            yield* until("the admitted hook to return", exists(files.at("hook-returning")))
          }
          yield* shutdown(server.cli, files.db)
          expect(
            yield* query(files.db, "SELECT id FROM messages WHERE thread_id=? AND content='write held in hook'", [id]),
          ).toStrictEqual([])
          expect(yield* query(files.db, "SELECT value FROM kv WHERE thread_id=? AND key='late'", [id])).toStrictEqual(
            [],
          )
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      45_000,
    )
  }
})

describe("graceful shutdown", () => {
  it.live(
    "SIGTERM stops accepting connections, drains an in-flight write and releases the holder",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files)
        const response = yield* Effect.forkScoped(server.call(id, "disconnect/delayed"))
        yield* until("the in-flight handler", exists(files.at("entered")))
        yield* server.cli.signal("SIGTERM")
        const disconnected = Effect.promise(() =>
          fetch(`${server.url}/threads/${id}/public`, { headers: { connection: "close" } }).then(
            async (r) => {
              await r.arrayBuffer()
              return false
            },
            () => true,
          ),
        )
        yield* until("the listening socket to close", disconnected)
        expect(yield* query(files.db, "SELECT pid FROM holders WHERE pid=?", [server.cli.pid])).toEqual([
          { pid: server.cli.pid },
        ])
        expect(yield* exists(files.at("aborted"))).toBe(false)
        yield* touch(files.at("release"))
        const r = yield* Fiber.join(response)
        expect([r.status, yield* Effect.promise(() => r.text())]).toStrictEqual([200, "late response"])
        expect(yield* server.cli.exit).toBe(0)
        expect(yield* query(files.db, "SELECT value FROM kv WHERE thread_id=? AND key='late'", [id])).toEqual([
          { value: "true" },
        ])
        expect(yield* query(files.db, "SELECT id FROM holders WHERE pid=?", [server.cli.pid])).toStrictEqual([])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
})

describe("response streams", () => {
  it.live(
    "keeps the response stream open after return and cancels it on disconnect",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files)
        const controller = new AbortController()
        const r = yield* server.call(id, "disconnect/stream", { signal: controller.signal })
        const reader = r.body?.getReader()
        expect.assert(reader)
        expect(yield* Effect.promise(() => reader.read())).toStrictEqual({ value: new Uint8Array([17]), done: false })
        yield* touch(files.at("probe-settled"))
        yield* until("the post-return write", exists(files.at("settled-token")))
        expect(yield* (yield* FileSystem.FileSystem).readFileString(files.at("settled-token"))).toBe("refused")
        expect(
          yield* query(files.db, "SELECT value FROM kv WHERE key='after-return' AND thread_id=?", [id]),
        ).toStrictEqual([])
        expect(yield* exists(files.at("cancelled"))).toBe(false)
        controller.abort()
        yield* until("transport cancellation", exists(files.at("cancelled")))
        yield* until("handler request signal", exists(files.at("aborted")))
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
})

// M4-3b fix round 1, F6: the package's fields as each listener writes them. The client keeps one Set-Cookie per line.
describe("package responses on the listener", () => {
  it.live(
    "passes both same-name cookies and a repeated field through and adds no content type",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files)
        const r = yield* server.call(id, "cookies")
        expect({
          status: r.status,
          cookies: r.headers.getSetCookie(),
          repeated: r.headers.get("x-multi"),
          type: r.headers.get("content-type"),
          body: [...new Uint8Array(yield* Effect.promise(() => r.arrayBuffer()))],
        }).toStrictEqual({
          status: 200,
          cookies: ["ui=dark; Path=/", "ui=compact; Path=/settings"],
          repeated: "a, b",
          type: null,
          body: [1],
        })
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

// M4-3b fix round 2, F6: a package's correct, explicit length reaches the client with the fields round 1 kept.
describe("package response length on the listener", () => {
  it.live(
    "keeps a package's explicit Content-Length with its media type, date and both same-name cookies",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files)
        const r = yield* server.call(id, "fields")
        expect({
          status: r.status,
          length: r.headers.get("content-length"),
          chunked: r.headers.get("transfer-encoding"),
          type: r.headers.get("content-type"),
          date: r.headers.get("date"),
          cookies: r.headers.getSetCookie(),
          body: [...new Uint8Array(yield* Effect.promise(() => r.arrayBuffer()))],
        }).toStrictEqual({
          status: 200,
          length: "1",
          chunked: null,
          type: "application/x-package",
          date: "Thu, 01 Jan 1970 00:00:00 GMT",
          cookies: ["ui=dark; Path=/", "ui=compact; Path=/settings"],
          body: [1],
        })
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

// M4-3b fix round 2, F7: two correctly framed requests written at once on one connection, the second asking to close
// it. The deadline over each response body must leave both replies whole and in order.
describe("pipelined requests on the listener", () => {
  it.live(
    "answers two pipelined requests on one kept-alive connection whole and in order",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files)
        const request = (bytes: string, connection: string) =>
          `POST /threads/${id}/input?read HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${bytes.length}\r\nConnection: ${connection}\r\n\r\n${bytes}`
        const wire = yield* pipelined(files, server.url, [request("1234", "keep-alive"), request("4321", "close")])
        expect({
          statuses: [...wire.matchAll(/HTTP\/1\.1 (?<status>\d{3})/gu)].map((match) => match.groups?.status),
          bodies: [...wire.matchAll(/"bytes":\[[\d,]*\]/gu)].map((match) => match[0]),
        }).toStrictEqual({ statuses: ["200", "200"], bodies: ['"bytes":[49,50,51,52]', '"bytes":[52,51,50,49]'] })
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

// M4-3b fix round 3, F6 and F7: an authenticated controller's 1 KiB binary body, written on one connection ahead of a
// short reply that closes it. A declared length frames the body, with or without a content type, and any other body
// goes chunked (M4-3b fix round 4). Both replies arrive whole and in order.
describe("ready and streamed bodies on the listener", () => {
  it.live(
    "keeps a declared length, sends every other body chunked, and answers the pipelined reply after each",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const key = yield* addAdminKey(files)
        const server = yield* listen(files)
        const request = (kind: string, connection: string) =>
          `GET /threads/${id}/body/${kind} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${key}\r\nConnection: ${connection}\r\n\r\n`
        const bytes = String.fromCodePoint(...Array.from({ length: 1024 }, (_, i) => i & 255))
        const text = { status: "200", length: null, chunked: true, body: "ready" }
        for (const [kind, length] of [
          ["declared", "1024"],
          ["ready", null],
          ["untyped", "1024"],
          ["streamed", null],
        ] as const) {
          const wire = yield* pipelined(files, server.url, [request(kind, "keep-alive"), request("text", "close")])
          expect([kind, responses(wire)]).toStrictEqual([
            kind,
            [{ status: "200", length, chunked: length === null, body: bytes }, text],
          ])
        }
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

const authorized = (files: Files) => addAdminKey(files)
const get = (id: string, key: string, path: string, connection: string) =>
  `GET /threads/${id}/${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${key}\r\nConnection: ${connection}\r\n\r\n`

// M4-3b fix round 4, F7: the first handler stays pending across event-loop tasks, after a timer and a file read or
// between the halves of its body, while the next request already waits on the connection. Both replies arrive whole
// and in order on both runtimes, as Node's listener has always sent them.
describe("pipelined requests behind a handler that waits across event-loop tasks", () => {
  it.live(
    "answers a handler that waits on a timer and I/O, and a body paced by timers, before the pipelined reply",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const key = yield* authorized(files)
        const server = yield* listen(files)
        const bytes = String.fromCodePoint(...Array.from({ length: 1024 }, (_, i) => i & 255))
        const text = { status: "200", length: null, chunked: true, body: "ready" }
        for (const [kind, length] of [
          ["waited", "1024"],
          ["paced", null],
        ] as const) {
          const wire = yield* pipelined(files, server.url, [
            get(id, key, `body/${kind}`, "keep-alive"),
            get(id, key, "body/text", "close"),
          ])
          expect([kind, responses(wire)]).toStrictEqual([
            kind,
            [{ status: "200", length, chunked: length === null, body: bytes }, text],
          ])
        }
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

// M4-3b fix round 4, F6: a package that buffered a chunked upstream's body and kept its fields. The listener frames the
// body as the package's Transfer-Encoding says and adds no Content-Length beside it (RFC 9112 section 6.2).
describe("a package's own chunked framing on the listener", () => {
  it.live(
    "sends a buffered body under the package's Transfer-Encoding with no Content-Length, then the pipelined reply",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const key = yield* authorized(files)
        const server = yield* listen(files)
        const wire = yield* pipelined(files, server.url, [
          get(id, key, "body/proxied", "keep-alive"),
          get(id, key, "body/text", "close"),
        ])
        const [head = ""] = wire.split("\r\n\r\n")
        expect({
          fields: head
            .split("\r\n")
            .filter((line) => /^(?:content-length|transfer-encoding):/iu.test(line))
            .map((line) => line.toLowerCase()),
          responses: responses(wire),
        }).toStrictEqual({
          fields: ["transfer-encoding: chunked"],
          responses: [
            { status: "200", length: null, chunked: true, body: "hello world" },
            { status: "200", length: null, chunked: true, body: "ready" },
          ],
        })
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

// M4-3b fix round 4, F6: one ready array past 16 MiB with the package's matching length.
describe("a large declared length on the listener", () => {
  it.live(
    "keeps the declared Content-Length of a 17 MiB ready body",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const key = yield* authorized(files)
        const server = yield* listen(files)
        const r = yield* server.call(id, "body/large", { headers: { authorization: `Bearer ${key}` } })
        const received = new Uint8Array(yield* Effect.promise(() => r.arrayBuffer()))
        expect({
          status: r.status,
          length: r.headers.get("content-length"),
          chunked: r.headers.get("transfer-encoding"),
          size: received.byteLength,
          sevens: received.every((byte) => byte === 7),
        }).toStrictEqual({ status: 200, length: "17825792", chunked: null, size: 17_825_792, sevens: true })
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

// M4-3b fix round 1, F7: the first byte arrives in time, and the rest waits past the deadline. The listener ends the
// transfer incomplete, the request's signal aborts and the package's body is cancelled.
describe("response deadline", () => {
  it.live(
    "ends a streamed body at the deadline after its first byte, aborts the signal and cancels the stream",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files, ["--endpoint-timeout", "1"])
        yield* Effect.addFinalizer(() => Effect.ignore(touch(files.at("release"))))
        const r = yield* server.call(id, "deadline")
        const reader = r.body?.getReader()
        expect.assert(reader)
        expect([r.status, yield* Effect.promise(() => reader.read())]).toStrictEqual([
          200,
          { value: new TextEncoder().encode("A"), done: false },
        ])
        const rest = Effect.promise(() =>
          reader.read().then(
            (next) => (next.done ? "done" : new TextDecoder().decode(next.value)),
            () => "ended incomplete",
          ),
        )
        expect(yield* Effect.raceFirst(rest, Effect.as(Effect.sleep("5 seconds"), "still open"))).toBe(
          "ended incomplete",
        )
        yield* until("the request signal to abort", exists(files.at("aborted")))
        yield* until("the package body to be cancelled", exists(files.at("cancelled")))
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})

describe("graceful shutdown with idle keep-alive and in-flight stream", () => {
  it.live(
    "keeps an in-flight stream alive past shutdown and exits quickly once it drains despite idle keep-alive sockets",
    () =>
      Effect.gen(function* () {
        const files = yield* setup
        const id = yield* seed(files)
        const server = yield* listen(files)
        yield* Effect.addFinalizer(() => Effect.ignore(touch(files.at("release"))))
        const stream = yield* server.call(id, "deadline")
        const reader = stream.body?.getReader()
        expect.assert(reader)
        const first = yield* Effect.promise(() => reader.read())
        expect(stream.status).toBe(200)
        expect(first.done).toBe(false)
        expect(new TextDecoder().decode(first.value)).toBe("A")
        const ok = yield* server.call(id, "public")
        expect([ok.status, yield* json(ok)]).toStrictEqual([200, anonymous])
        yield* server.cli.signal("SIGTERM")
        yield* Effect.sleep("150 millis")
        expect(yield* exists(files.at("aborted"))).toBe(false)
        const started = performance.now()
        yield* touch(files.at("release"))
        let remainder = ""
        const decoder = new TextDecoder()
        for (;;) {
          const chunk = yield* Effect.promise(() => reader.read())
          if (chunk.done) {
            remainder += decoder.decode()
            break
          }
          remainder += decoder.decode(chunk.value, { stream: true })
        }
        expect(remainder).toBe("B")
        expect(yield* server.cli.exit, server.cli.err.join("\n")).toBe(0)
        expect(performance.now() - started).toBeLessThan(2000)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    20_000,
  )
})
