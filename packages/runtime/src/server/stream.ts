import { Data, Deferred, Duration, Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import type { HttpServerRequest } from "effect/http/HttpServerRequest"
import { CloseEvent } from "effect/socket/Socket"
import { SqlClient } from "effect/sql/SqlClient"
import { heartbeat, outboundBytes, terminate } from "#platform"
import { threadProjector } from "#runtime/execution/projection.ts"
import { callerOf } from "#runtime/server/auth.ts"
import { queryCount } from "#runtime/server/body.ts"
import type { Slot, Streams } from "#runtime/server/connections.ts"
import { statusFrame } from "#runtime/server/hub.ts"
import type { Connection, Filter, Hub } from "#runtime/server/hub.ts"
import { callerByHash } from "#runtime/store/keys.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Client API section 16 and design note rules 28 to 32: GET {prefix}/threads/{id}/stream.

class StreamRefused extends Data.TaggedError("StreamRefused")<{
  readonly code: "invalid_upgrade" | "invalid_query" | "too_many_streams"
}> {}

// Rule 32: a frame is written only while the pending output stays within 4 MiB, or when nothing is pending.
const OUTPUT_LIMIT = 4 * 1024 * 1024
// Rule 31: Bun sets no TCP keepalive, so a server ping finds a vanished peer. One without a pong by the next is cut off.
const HEARTBEAT = Duration.seconds(30)
// M5-3: how long a lingering close waits for the peer's Close frame before it cuts the socket off, so a stalled peer
// cannot hold a --max-streams slot or a deletion's quiescence on either runtime.
const CLOSE_TIMEOUT = Duration.seconds(30)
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

// Client API section 16's query: depth defaults to 0, includeSilent holds only for true, and reasoning holds for any value
// but the empty string, 0, and false. A depth that is not a count answers 400, as a message read's does (rule 9).
const filterOf = (query: URLSearchParams) => {
  const reasoning = query.get("reasoning")
  const depth = query.get("depth")
  return Effect.map(depth === null ? Effect.succeed(0) : queryCount(depth), (count): Filter => ({
    depth: count,
    includeSilent: query.get("includeSilent") === "true",
    reasoning: reasoning !== null && !["", "0", "false"].includes(reasoning),
  })).pipe(Effect.mapError(() => new StreamRefused({ code: "invalid_query" })))
}

// Rule 30: after the handshake, the boundary decides the first frame. A deleting or missing thread closes with 1000.
// A store failure there closes with 1011, since the upgrade has been accepted.
const opening = (hub: Hub, connection: Connection, threadId: string) =>
  Effect.gen(function* () {
    const found = yield* hub.boundary(connection)
    if (found === undefined || found.deleting) {
      return 1000
    }
    return yield* statusFrame(threadId, found.status)
  }).pipe(Effect.orElseSucceed(() => 1011))

// Rules 29 to 32: the upgrade, the status frame, and the reader, until the socket closes. The reader answers the exact
// text stream_ping and ignores every other frame, so nothing it reads runs work (section 16.3).
const session = (request: HttpServerRequest, slot: Slot, filter: Filter, hub: Hub) =>
  Effect.gen(function* () {
    // Rule 30 (B6): capture starts before the upgrade is accepted, so nothing committed after the 101 is missed.
    const connection = yield* Effect.acquireRelease(hub.register(slot.threadId, filter), hub.unregister)
    const socket = yield* request.upgrade
    const writer = yield* socket.writer
    const reader = yield* socket.reader
    const done = yield* Deferred.make<undefined>()
    const lingering = yield* Deferred.make<undefined>()
    const finish = Effect.asVoid(Deferred.succeed(done, undefined))
    let closed = false
    let lingered = false
    // Rule 26: Effect's close writer returns once it calls ws.close(). A lingering close leaves the reader to end the
    // session at the socket's close event, and stops the heartbeat for the close timeout (M5-3).
    const close = (code: number, linger = false) =>
      Effect.suspend(() => {
        if (closed) {
          return Effect.void
        }
        closed = true
        if (linger) {
          lingered = true
          return Effect.andThen(
            Deferred.succeed(lingering, undefined),
            writer.write(new CloseEvent(code)).pipe(Effect.catch(() => finish)),
          )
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
          ? writer.write(text).pipe(Effect.catch(() => close(1011)))
          : close(1013)
      })
    slot.close = close
    // M5-3: arm the lingering close timeout immediately so a Close sent during opening or replay still cuts off a
    // stalled peer after CLOSE_TIMEOUT.
    yield* Effect.forkScoped(
      Deferred.await(lingering).pipe(
        Effect.andThen(Effect.sleep(CLOSE_TIMEOUT)),
        Effect.andThen(Effect.sync(() => terminate(request))),
        Effect.andThen(finish),
      ),
    )
    const run = Effect.gen(function* () {
      if (slot.revoked && !closed) {
        return yield* close(1008)
      }
      const first = slot.fenced || closed ? 1000 : yield* opening(hub, connection, slot.threadId)
      // M5-3: a revocation or a deletion's fence can land while opening reads the boundary, so neither the snapshot nor
      // the buffer goes out once either has. Revocation preserves a lingering deletion close already in progress.
      if (slot.revoked && !closed) {
        return yield* close(1008)
      }
      if (!(slot.fenced || closed)) {
        if (typeof first === "string") {
          yield* send(first)
          if (!closed) {
            yield* hub.open(connection, send)
          }
        } else if (first !== 1000) {
          return yield* close(first)
        }
      }
      if (first === 1000 || slot.fenced) {
        yield* close(1000, true)
      }
      if (closed && !lingered) {
        return
      }
      // Rule 31: a ping each heartbeat while the socket is open. Once a lingering close starts, pings stop and the
      // close-timeout watchdog ends the session if the peer never answers within CLOSE_TIMEOUT.
      if (!closed) {
        yield* Effect.forkScoped(
          Effect.raceFirst(
            Deferred.await(lingering),
            Effect.forever(
              Effect.andThen(
                Effect.sleep(HEARTBEAT),
                Effect.sync(() => closed || heartbeat(request)),
              ),
            ),
          ),
        )
      }
      return yield* Effect.forever(
        Effect.flatMap(reader.pull, (frames) =>
          Effect.forEach(frames, (frame) => (frame === PING ? send(PONG) : Effect.void), {
            concurrency: 1,
            discard: true,
          }),
        ),
      )
    })
    return yield* Effect.raceFirst(Deferred.await(done), run)
  }).pipe(
    Effect.scoped,
    Effect.catchTag("SocketError", () => Effect.void),
  )

// Rule 29: validate the handshake and the query, and read the thread's secret set once, before accepting the upgrade, so
// a bad header or query or a store that cannot project answers with Spindle's HTTP JSON error instead of upgrading and
// closing. The snapshot itself is read at the boundary (rule 30).
export const prepareStream = Effect.fnUntraced(function* (request: HttpServerRequest, url: URL, threadId: string) {
  if (!upgradeable(request)) {
    return yield* new StreamRefused({ code: "invalid_upgrade" })
  }
  const filter = yield* filterOf(url.searchParams)
  yield* threadProjector(threadId)
  return filter
})

// Rule 29: once the handshake is accepted, the HTTP request deadline ends and the response is never sent.
export const runStream = Effect.fnUntraced(function* (
  request: HttpServerRequest,
  slot: Slot,
  filter: Filter,
  hub: Hub,
) {
  yield* session(request, slot, filter, hub)
  return HttpServerResponse.empty()
})
