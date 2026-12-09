import { describe, expect } from "@effect/vitest"
import { Context, Effect } from "effect"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { purgeServer, responseBody, tree } from "#runtime/test/server/purge-fixtures.ts"
import { streamTest } from "#runtime/test/server/stream-fixtures.ts"

describe("terminated thread refusals", () => {
  streamTest(
    "refuses a malformed, anonymous, foreign, or missing request on a terminated thread as on an open one",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      yield* tree(s)
      yield* Context.get(s.stores, RunStore).terminate("P", external)
      const other = yield* s.issue("other", "owner")
      const refusals = [
        [s.request("threads/P", "PATCH", s.owner, { tags: "ended" }), 400, "invalid_body"],
        [s.request("threads/P", "GET", null), 401, "unauthenticated"],
        [s.request("threads/P/messages", "GET", other), 403, "forbidden"],
        [s.request("threads/P/messages/missing", "DELETE"), 404, "message_not_found"],
      ] as const
      for (const [request, status, code] of refusals) {
        expect(yield* responseBody(yield* request, status)).toMatchObject({ error: { code } })
      }
    }),
  )
})
