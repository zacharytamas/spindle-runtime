import { describe, expect } from "@effect/vitest"
import { Effect } from "effect"
import { frameServer, messageFrame, nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import { streamTest } from "#runtime/test/server/stream-fixtures.ts"

describe("durable stream filters", () => {
  streamTest(
    "applies inclusive depth and literal includeSilent per connection and always delivers thread status",
    Effect.gen(function* () {
      const { sql, subscribe } = yield* frameServer()
      const subscriptions = [
        { peer: yield* subscribe(), ids: ["root"] },
        { peer: yield* subscribe("?depth=1"), ids: ["root", "nested"] },
        { peer: yield* subscribe("?includeSilent=true"), ids: ["root", "silent"] },
        { peer: yield* subscribe("?depth=1&includeSilent=TRUE"), ids: ["root", "nested"] },
      ]
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO messages(id,thread_id,role,created_at,depth,parent_id,silent,status) VALUES
          ('root','mine','user',1,0,NULL,0,'completed'),
          ('nested','mine','user',2,1,'root',0,'completed'),
          ('silent','mine','user',3,0,NULL,1,'completed')`
          yield* sql`UPDATE threads SET run_state='failed', run_since=900, run_reason='end' WHERE id='mine'`
        }),
      )
      for (const { peer, ids } of subscriptions) {
        for (const id of ids) {
          yield* messageFrame(peer, id)
        }
        expect(yield* nextFrame(peer, "unfiltered status")).toEqual({
          type: "thread_status",
          status: { state: "failed", since: 900, reason: "end" },
        })
      }
    }),
  )
})
