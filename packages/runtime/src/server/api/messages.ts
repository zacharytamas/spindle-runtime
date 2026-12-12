import { Data, Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { threadProjector } from "#runtime/execution/projection.ts"
import { queryCount } from "#runtime/server/body.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"

class MessageRefused extends Data.TaggedError("MessageRefused")<{
  readonly code: "invalid_query" | "message_not_found" | "message_busy"
}> {}

// Client API design note rule 13: a record whose stable identifier holds a classified value refuses the page, so the
// read answers 500 rather than send a changed id.
class Unpublishable extends Data.TaggedError("Unpublishable") {}

// Client API section 11 and design note rule 17: Spindle's largest page. A larger limit is read as this one
// (DIVERGENCES.md), so a client that asks for more still gets a full page and hasMore.
const MAX_PAGE = 1000

// Rule 9: a count is a decimal safe integer, or 400.
export const countOf = (query: URLSearchParams, name: string, fallback: number) => {
  const given = query.get(name)
  return given === null
    ? Effect.succeed(fallback)
    : Effect.mapError(queryCount(given), () => new MessageRefused({ code: "invalid_query" }))
}

const pageQuery = (query: URLSearchParams) =>
  Effect.gen(function* () {
    const order = query.get("order") ?? "desc"
    if (order !== "asc" && order !== "desc") {
      return yield* new MessageRefused({ code: "invalid_query" })
    }
    return {
      limit: Math.min(yield* countOf(query, "limit", 100), MAX_PAGE),
      offset: yield* countOf(query, "offset", 0),
      order,
      // Section 11: any value other than true is false.
      includeSilent: query.get("includeSilent") === "true",
      depth: yield* countOf(query, "depth", 0),
    } as const
  })

// Client API section 11 and design note rules 12, 13, and 17: a page in created_at order, each record in its decoded
// form and projected with the thread's current secret set. A terminated thread reads as an open one.
export const messagesRead = Effect.fnUntraced(function* (threadId: string, query: URLSearchParams) {
  const page = yield* (yield* MessageStore).page(threadId, yield* pageQuery(query))
  const project = yield* threadProjector(threadId)
  const messages = yield* Effect.try({
    try: () => page.messages.map(project.message),
    catch: () => new Unpublishable(),
  })
  return HttpServerResponse.jsonUnsafe({ ...page, messages }, { status: 200 })
})

// Client API section 13 and design note rules 12 and 22: deleteMessage at rest, which commits on a terminated thread
// (decision 3). A call that is still open answers 409 (M1-6 decision 8). No frame is sent.
export const messageDelete = Effect.fnUntraced(function* (threadId: string, messageId: string) {
  const deleted = yield* (yield* MessageStore)
    .deleteMessage(threadId, messageId, external)
    .pipe(Effect.catchTag("CallerHasOpenCalls", () => Effect.fail(new MessageRefused({ code: "message_busy" }))))
  if (!deleted) {
    return yield* new MessageRefused({ code: "message_not_found" })
  }
  return HttpServerResponse.jsonUnsafe({ success: true }, { status: 200 })
})

/** @internal */
export type { MessageRefused, Unpublishable }
