import { Data, Deferred, Duration, Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import type { HttpServerRequest } from "effect/http/HttpServerRequest"
import { CloseEvent } from "effect/socket/Socket"
import { SqlClient } from "effect/sql/SqlClient"
import { heartbeat, outboundBytes } from "#platform"
import { threadProjector } from "#runtime/execution/projection.ts"
import { callerOf } from "#runtime/server/auth.ts"
import type { Slot, Streams } from "#runtime/server/connections.ts"
import { microseconds } from "#runtime/server/time.ts"
import { callerByHash } from "#runtime/store/keys.ts"
import type { Thread } from "#runtime/store/model.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Client API section 16 and design note rules 28 to 32: GET {prefix}/threads/{id}/stream.

class StreamRefused extends Data.TaggedError("StreamRefused")<{
  readonly code: "invalid_upgrade" | "too_many_streams"
}> {}

// Rule 32: a frame is written only while the pending output stays within 4 MiB, or when nothing is pending.
const OUTPUT_LIMIT = 4 * 1024 * 1024
// Rule 31: Bun sets no TCP keepalive, so a server ping finds a vanished peer. One without a pong by the next is cut off.
const HEARTBEAT = Duration.seconds(30)
const PING = "stream_ping"
const PONG = "stream_pong"
const utf8 = new TextEncoder()

// Rule 28 and section 4 items 3 and 4: a ticket in the query authenticates as the key that issued it, while that key is
// live. Any ticket burns, whatever else fails. Without one, the Authorization header decides, as on every route.
export const streamCaller = (request: HttpServerRequest, url: URL, streams: Streams) => {
  const ticket = url.searchParams.get("ticket")
  if (ticket === null) {
    return callerOf(request.headers.authorization)
  }
  return Effect.flatMap(streams.tickets.consume(ticket, request.originalUrl), (hash) =>
    hash === undefined ? Effect.succeed(null) : SqlClient.use((sql) => callerByHash(sql, hash)),
  )
}

// RFC 7230 token characters, which ws 8.23's subprotocol parser accepts, around commas with optional spaces or tabs.
const SUBPROTOCOLS = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:[ \t]*,[ \t]*[!#$%&'*+.^_`|~0-9A-Za-z-]+)*$/u

const subprotocolsValid = (header: string) => {
  const names = header.split(",").map((name) => name.trim())
  return SUBPROTOCOLS.test(header) && new Set(names).size === names.length
}

// Rule 29: every check ws 8.23's handleUpgrade makes under Spindle's options, and Node's own test that the connection
// asks for an upgrade, so ws never writes a refusal of its own.
const upgradeable = (request: HttpServerRequest) => {
  const { headers } = request
  const connection = (headers.connection ?? "").toLowerCase().split(",")
  const version = Number(headers["sec-websocket-version"])
  const protocol = headers["sec-websocket-protocol"]
  return (
    request.method === "GET" &&
    headers.upgrade?.toLowerCase() === "websocket" &&
    someIndex(connection, (token) => token.trim() === "upgrade") &&
    /^[+/0-9A-Za-z]{22}==$/u.test(headers["sec-websocket-key"] ?? "") &&
    (version === 8 || version === 13) &&
    (protocol === undefined || subprotocolsValid(protocol))
  )
}

// Section 16.1 item 2 and design note rule 13: the stored run status, projected with the thread's current secret set.
// shortcut: the status is the one the handshake read, upgrade when M5-9's registration transaction reads it.
const snapshot = Effect.fnUntraced(function* (thread: Thread) {
  const project = yield* threadProjector(thread.id)
  const { state, since, reason } = thread.status
  const status = { state, since: microseconds(since), reason: typeof reason === "string" ? project.text(reason) : null }
  return JSON.stringify({ type: "thread_status", status })
})

// Rules 29 to 32: the upgrade, the status frame, and the reader, until the socket closes. The reader answers the exact
// text stream_ping and ignores every other frame, so nothing it reads runs work (section 16.3).
const session = (request: HttpServerRequest, slot: Slot, initial: string) =>
  Effect.gen(function* () {
    const socket = yield* request.upgrade
    const writer = yield* socket.writer
    const reader = yield* socket.reader
    const done = yield* Deferred.make<undefined>()
    const finish = Effect.asVoid(Deferred.succeed(done, undefined))
    let closed = false
    // Rule 26: Effect's close writer returns once it calls ws.close(). A lingering close leaves the reader to end the
    // session at the socket's close event.
    const close = (code: number, linger = false) =>
      Effect.suspend(() => {
        if (closed) {
          return Effect.void
        }
        closed = true
        if (linger) {
          return writer.write(new CloseEvent(code)).pipe(Effect.catch(() => finish))
        }
        return Effect.andThen(Effect.ignore(writer.write(new CloseEvent(code))), finish)
      })
    const send = (text: string) =>
      Effect.suspend(() => {
        if (closed) {
          return Effect.void
        }
        const pending = outboundBytes(request)
        return pending === 0 || pending + utf8.encode(text).byteLength <= OUTPUT_LIMIT
          ? writer.write(text)
          : close(1013)
      })
    slot.close = close
    if (slot.revoked) {
      return yield* close(1008)
    }
    if (slot.fenced) {
      yield* close(1000, true)
    }
    yield* send(initial)
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.andThen(
          Effect.sleep(HEARTBEAT),
          Effect.sync(() => heartbeat(request)),
        ),
      ),
    )
    return yield* Effect.raceFirst(
      Deferred.await(done),
      Effect.forever(
        Effect.flatMap(reader.pull, (frames) =>
          Effect.forEach(frames, (frame) => (frame === PING ? send(PONG) : Effect.void), {
            concurrency: 1,
            discard: true,
          }),
        ),
      ),
    )
  }).pipe(
    Effect.scoped,
    Effect.catchTag("SocketError", () => Effect.void),
  )

// Rule 29: validate the handshake and prepare the projected first frame before accepting the upgrade, so any bad
// header or store failure answers with Spindle's HTTP JSON error instead of upgrading and closing.
export const prepareStream = Effect.fnUntraced(function* (request: HttpServerRequest, thread: Thread) {
  if (!upgradeable(request)) {
    return yield* new StreamRefused({ code: "invalid_upgrade" })
  }
  return yield* snapshot(thread)
})

// Rule 29: once the handshake is accepted, the HTTP request deadline ends and the response is never sent.
export const runStream = Effect.fnUntraced(function* (request: HttpServerRequest, slot: Slot, initial: string) {
  yield* session(request, slot, initial)
  return HttpServerResponse.empty()
})
