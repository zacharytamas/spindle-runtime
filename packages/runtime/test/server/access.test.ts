import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import {
  anonymous,
  appLayer,
  body,
  credential,
  identified,
  json,
  open,
  unauthorized,
} from "#runtime/test/server/app.ts"

describe("endpoint access", () => {
  it.effect("resolves only a verified bearer key and projects the caller on public and default-access endpoints", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const { key, headers } = yield* credential
      const bad = { authorization: `Bearer ${crypto.randomUUID()}` }
      for (const [path, h, status, result] of [
        ["public", {}, 200, anonymous],
        ["public", bad, 200, anonymous],
        ["public", headers, 200, identified],
        ["private", headers, 200, identified],
        ["private", {}, 401, unauthorized],
        ["private", bad, 401, unauthorized],
        [`private?access_token=${key}`, {}, 401, unauthorized],
        ["private", { authorization: `Basic ${key}` }, 401, unauthorized],
      ] as const) {
        const r = yield* app.call(path, { headers: h })
        expect([r.status, yield* json(r)]).toStrictEqual([status, result])
      }
    }).pipe(Effect.provide(appLayer())),
  )

  // M4-3b fix round 1, F10: the scheme is case-insensitive and one or more spaces separate it from the credential. Any
  // other separator or trailing text is not a Bearer credential, so the caller is anonymous.
  it.effect("accepts a Bearer credential after one or more spaces and refuses every other form", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const { key } = yield* credential
      for (const [authorization, result] of [
        [`Bearer  ${key}`, identified],
        [`bEaReR    ${key}`, identified],
        [`Bearer\t${key}`, anonymous],
        [`Bearer${key}`, anonymous],
        [`Bearer ${key} extra`, anonymous],
        [`Bearer ${key}x`, anonymous],
        [`Basic  ${key}`, anonymous],
      ] as const) {
        const r = yield* app.call("public", { headers: { authorization } })
        expect([authorization.slice(0, 10), r.status, yield* json(r)]).toStrictEqual([
          authorization.slice(0, 10),
          200,
          result,
        ])
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("answers 401 before looking up a missing thread on an authenticated route", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const r = yield* app.send("missing/private")
      expect([r.status, yield* json(r)]).toStrictEqual([401, unauthorized])
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("thread access policy", () => {
  it.effect("refuses a denied caller before invocation and exposes the policy result on public routes", () =>
    Effect.gen(function* () {
      const seen: [string, string][] = []
      const app = yield* open({
        maxBody: 1,
        policy: (caller, thread) => {
          seen.push([caller.id, thread.id])
          return false
        },
      })
      const { headers } = yield* credential
      for (const h of [{}, headers]) {
        const r = yield* app.call("private", { method: "POST", headers: h, body: "oversized input" })
        expect([r.status, yield* json(r)]).toStrictEqual(
          "authorization" in h ? [403, body("forbidden", "Thread access denied.")] : [401, unauthorized],
        )
      }
      expect(yield* ThreadStore.use((s) => s.getValue(app.id, "private-called"))).toBeNull()
      const r = yield* app.call("public", { headers })
      expect([r.status, yield* json(r)]).toStrictEqual([200, { ...identified, threadAccess: false }])
      expect(seen).toStrictEqual([
        ["key:operator", app.id],
        ["key:operator", app.id],
      ])
    }).pipe(Effect.provide(appLayer())),
  )
})
