import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { ModelCallStore } from "#runtime/store/ModelCallStore.ts"

// M7 rule 13: a live thread's model call records, oldest first, as the store redacted them.
export const modelCallHistory = Effect.fnUntraced(function* (threadId: string) {
  const calls = yield* ModelCallStore.use((store) => store.listByThread(threadId))
  return HttpServerResponse.jsonUnsafe({ calls }, { status: 200 })
})
