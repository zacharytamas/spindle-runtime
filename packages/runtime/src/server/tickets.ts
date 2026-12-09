import { Clock, Data, Duration, Effect, Schema } from "effect"
import { HttpServerResponse } from "effect/http"
import { jsonBody } from "#runtime/server/body.ts"
import { rawPath, threadPath } from "#runtime/server/match.ts"
import type { KeyCaller } from "#runtime/store/keys.ts"
import { freshSecret } from "#runtime/store/keys.ts"

// Client API design note rule 28 (Client API section 4, server rule 11): stream tickets, held in memory only. A ticket
// lives 60 seconds by the monotonic clock, and a key holds at most 32 unused ones, so a new one evicts its oldest.
const TICKET_SECONDS = 60
const TICKET_NANOS = Duration.toNanosUnsafe(Duration.seconds(TICKET_SECONDS))
const PER_KEY = 32

class InvalidPathname extends Data.TaggedError("InvalidPathname") {}

interface Ticket {
  readonly hash: string
  readonly pathname: string
  readonly expires: bigint
}

export const makeTickets = () => {
  const live = new Map<string, Ticket>()
  // Each key's tickets, oldest first, as a Set keeps insertion order.
  const byKey = new Map<string, Set<string>>()
  const drop = (ticket: string) => {
    const found = live.get(ticket)
    live.delete(ticket)
    const own = found && byKey.get(found.hash)
    own?.delete(ticket)
    if (found && own?.size === 0) {
      byKey.delete(found.hash)
    }
    return found
  }
  const issue = (hash: string, pathname: string) =>
    Effect.map(Clock.monotonicTimeNanos, (now) => {
      const ticket = freshSecret()
      const own = byKey.get(hash) ?? new Set()
      byKey.set(hash, own)
      for (const oldest of own) {
        if (own.size < PER_KEY) {
          break
        }
        drop(oldest)
      }
      own.add(ticket)
      live.set(ticket, { hash, pathname, expires: now + TICKET_NANOS })
      return ticket
    })
  // Section 4 items 5, 6, and 8: the ticket is deleted before it is checked, so a mismatch burns it too. The raw target's
  // path, before the router's WHATWG parse and without the query, must equal pathname exactly. Gives the issuing key's
  // digest, which the caller then checks is still live.
  const consume = (ticket: string, target: string) =>
    Effect.map(Clock.monotonicTimeNanos, (now) => {
      const found = drop(ticket)
      return found !== undefined && found.pathname === rawPath(target) && now < found.expires ? found.hash : undefined
    })
  // Rule 31: the digests that live tickets hold, after expired tickets are dropped, and the drop of a revoked key's.
  const hashes = (now: bigint) => {
    for (const [ticket, { expires }] of live) {
      if (now >= expires) {
        drop(ticket)
      }
    }
    return byKey.keys()
  }
  const revoke = (hash: string) => {
    for (const ticket of byKey.get(hash) ?? []) {
      drop(ticket)
    }
  }
  return { issue, consume, hashes, revoke }
}
export type Tickets = ReturnType<typeof makeTickets>

// Section 4 item 2 and rule 28: a normalized path beneath the prefix, with no query or fragment, no empty, . or ..
// segment, and no percent-encoded ., / or \, that names a thread's stream route. Spindle refuses a raw \ as well, which
// the router's parse would read as /.
const streamPathname = (pathname: string, prefix: string) => {
  if (!pathname.startsWith("/") || !pathname.startsWith(`${prefix}/`) || /[?#\\]|%(?:2e|2f|5c)/iu.test(pathname)) {
    return false
  }
  const segments = pathname.slice(1).split("/")
  if (segments.includes("") || segments.includes(".") || segments.includes("..")) {
    return false
  }
  const path = threadPath(pathname, prefix)
  return path.kind === "thread" && path.segments?.length === 1 && path.segments[0] === "stream"
}

const ticketBody = jsonBody(Schema.Struct({ pathname: Schema.String }))

// Section 4 item 1: 200 with the ticket and Cache-Control: no-store. A bad pathname is an invalid body.
export const issueTicket = Effect.fnUntraced(function* (
  tickets: Tickets,
  caller: KeyCaller,
  bytes: Uint8Array,
  prefix: string,
) {
  const { pathname } = yield* ticketBody(bytes)
  if (!streamPathname(pathname, prefix)) {
    return yield* new InvalidPathname()
  }
  const ticket = yield* tickets.issue(caller.hash, pathname)
  return HttpServerResponse.jsonUnsafe(
    { ticket, expires_in: TICKET_SECONDS },
    { status: 200, headers: { "cache-control": "no-store" } },
  )
})
