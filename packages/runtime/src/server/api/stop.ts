import { Data, Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { RunStore } from "#runtime/store/RunStore.ts"

// Server rule 20: a stop whose write reaches the request's deadline before it commits names no flow.
export class StopLate extends Data.TaggedError("StopLate") {}

// Client API section 15 item 1: a stop request has no body.
export class StopBody extends Data.TaggedError("StopBody") {}

// Client API section 15 and design note rule 25. One transaction names the run's flow, or writes nothing when no run is
// in flight (item 3). After the commit, only the execution of that flow is cancelled, and the route answers without
// waiting for its settlement (item 4). The stop holds no tree and records no message (item 5 is a MAY Spindle does not
// take). A terminated thread is stopped as an open one is (rule 12).
export const threadStop = Effect.fnUntraced(function* (threadId: string, bytes: Uint8Array, deadline: bigint) {
  if (bytes.byteLength > 0) {
    return yield* new StopBody()
  }
  const flowId = yield* (yield* RunStore).stop(threadId, { at: deadline, late: () => new StopLate() })
  if (flowId !== null) {
    yield* (yield* ThreadSupervisor).cancelFlow(threadId, flowId)
  }
  return HttpServerResponse.jsonUnsafe({ status: "stopped" }, { status: 200 })
})
