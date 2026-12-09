import { Data, Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import type { Quiescing } from "#runtime/execution/deletion.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"

// Server rule 20: a deletion that reaches the request's deadline keeps every mark for its retry.
class DeleteLate extends Data.TaggedError("DeleteLate") {}

// Client API section 10 and design note rules 26 and 27: marks and quiesces the deletion set, purges it, and answers
// with every recorded member once the final transaction committed. A failure part-way keeps the marks (item 8).
export const threadDelete = Effect.fnUntraced(function* (threadId: string, streams: Quiescing, deadline: bigint) {
  const late = () => new DeleteLate()
  const deleted = yield* (yield* ThreadSupervisor).deleteThread(threadId, { streams, deadline: { at: deadline, late } })
  return HttpServerResponse.jsonUnsafe(
    { success: true, threadId, deletedThreadIds: deleted, deletedCount: deleted.length },
    { status: 200 },
  )
})
