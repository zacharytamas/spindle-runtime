import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { appLayer, credential, json, open } from "#runtime/test/server/app.ts"
import { invalidValues, requestStatus, seedPending } from "#runtime/test/server/bootstrap-fixtures.ts"

describe("runtime JSON bodies", () => {
  it.live("rejects malformed UTF-8, JSON, and field types and ignores unknown top-level fields", () =>
    Effect.gen(function* () {
      const app = yield* open({ policy: () => true }, "bootstrap_parent")
      const row = yield* seedPending(app.id)
      const { headers } = yield* credential
      const post = (wire: string | Uint8Array<ArrayBuffer>) =>
        app.call(`variables/${row.id}`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: wire,
        })
      // A permissive UTF-8 decoder could turn this into otherwise valid input with U+FFFD in the value.
      const malformed = new Uint8Array([...new TextEncoder().encode('{"values":{"BOOT_VALUE":"'), 0xff, 34, 125, 125])
      for (const wire of [malformed, '{"values":', '{"values":{"BOOT_VALUE":7}}']) {
        const r = yield* post(wire)
        expect([r.status, yield* json(r)]).toEqual([400, invalidValues])
        expect(yield* requestStatus(row.id)).toEqual([{ status: "pending", sealed_values: null }])
      }
      const r = yield* post(JSON.stringify({ future_field: 123, values: { BOOT_VALUE: crypto.randomUUID() } }))
      expect([r.status, yield* json(r)]).toEqual([201, { reference: expect.any(String) }])
    }).pipe(Effect.provide(appLayer())),
  )
})
