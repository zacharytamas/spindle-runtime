import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { makeHub } from "#runtime/server/hub.ts"
import type { Filter } from "#runtime/server/hub.ts"
import { installCapture } from "#runtime/store/capture.ts"
import { insertMessage } from "#runtime/test/server/durable-frame-fixtures.ts"
import { registryLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const filter: Filter = { depth: 0, includeSilent: false, reasoning: false }

const into = (received: string[]) => (text: string) => Effect.sync(() => received.push(JSON.parse(text).message_id))

describe("stream hub registration", () => {
  it.effect("delivers a frame captured before a registration to the held connection and never to the new one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      yield* installCapture(sql)
      yield* sql`INSERT INTO threads (id, agent_id, arguments, created_at) VALUES ('mine', 'sample/labeled', '{}', 1)`
      // No hub.run fiber, so a captured frame stays in temp.frames until a registration or a boundary drains it.
      const hub = makeHub(false)
      const first: string[] = []
      const second: string[] = []
      const held = yield* hub.register("mine", filter)
      yield* hub.boundary(held)
      yield* hub.open(held, into(first))
      yield* insertMessage(sql, "before-registration")
      expect(yield* sql`SELECT id FROM temp.frames`).toEqual([{ id: "before-registration" }])
      const joining = yield* hub.register("mine", filter)
      yield* insertMessage(sql, "after-registration")
      yield* hub.boundary(joining)
      yield* hub.open(joining, into(second))
      expect(first).toEqual(["before-registration", "after-registration"])
      expect(second).toEqual(["after-registration"])
    }).pipe(Effect.provide(Layer.merge(inMemory, registryLayer([])))),
  )
})
