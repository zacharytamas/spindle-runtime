import { describe, expect, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import {
  base64,
  bytesOf,
  opened,
  payloadColumn,
  randomKey,
  raw,
  referenceSeal,
  seed,
} from "#runtime/test/store/sealed-fixtures.ts"

const token = "synthetic-envelope-canary"
const damaged = (caseName: string, key: string, otherKey: string, id: string) =>
  Effect.promise(async () => {
    const good = await referenceSeal(caseName === "wrong key" ? otherKey : key, id, "TOKEN", token)
    const body = bytesOf(good.slice(3))
    switch (caseName) {
      case "missing envelope":
        return token
      case "malformed base64":
        return `v1.!${token}!`
      case "malformed authenticated base64":
        return `v1.!${good.slice(3)}`
      case "unknown version":
        return `v2.${good.slice(3)}`
      case "truncated tag":
        return `v1.${base64(body.slice(0, -1))}`
      case "modified ciphertext":
        body[12] = (body[12] ?? 0) ^ 1
        return `v1.${base64(body)}`
      default:
        return good
    }
  })

const rejectsRow = <A, E extends Error>(read: Effect.Effect<A, E>, forbidden: readonly string[]) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(read)
    expect(result._tag, "row decoder returned unauthenticated text").toBe("Failure")
    if (Result.isFailure(result)) {
      expect(result.failure).toMatchObject({ _tag: "InvalidSealedEnv" })
      for (const secret of forbidden) {
        expect(result.failure.message).not.toContain(secret)
        expect(JSON.stringify(result.failure)).not.toContain(secret)
      }
    }
  })

describe("authenticated thread_env reads", () => {
  for (const kind of [
    "missing envelope",
    "malformed base64",
    "malformed authenticated base64",
    "unknown version",
    "truncated tag",
    "modified ciphertext",
    "wrong key",
  ]) {
    it.effect(`rejects ${kind} in both row decoders with a value-free typed error`, () =>
      withDatabaseFile((db) => {
        const key = randomKey(),
          otherKey = randomKey()
        return Effect.gen(function* () {
          const id = yield* seed(token)
          const store = yield* ThreadStore
          const payload = yield* damaged(kind, key, otherKey, id)
          yield* raw(db, (sql) =>
            Effect.gen(function* () {
              const column = yield* payloadColumn(sql)
              yield* sql`UPDATE thread_env SET ${sql(column)}=${payload} WHERE thread_id=${id} AND name='TOKEN'`
            }),
          )
          const forbidden = [key, otherKey, token, payload]
          yield* rejectsRow(store.getEnv(id, "TOKEN"), forbidden)
          yield* rejectsRow(store.listEnv(id), forbidden)
        }).pipe(Effect.provide(opened(db, key)))
      }),
    )
  }

  for (const changed of ["thread", "name"] as const) {
    it.effect(`copying a row payload to another ${changed} fails authentication`, () =>
      withDatabaseFile((db) => {
        const key = randomKey()
        return Effect.gen(function* () {
          const id = yield* seed(token)
          const store = yield* ThreadStore
          const target = changed === "thread" ? (yield* store.createThread({ agentId: "assistant" })).id : id
          const name = changed === "name" ? "OTHER" : "TOKEN"
          yield* store.setEnv(target, name, "destination", "text", external)
          yield* raw(db, (sql) =>
            Effect.gen(function* () {
              const col = sql(yield* payloadColumn(sql))
              yield* sql`UPDATE thread_env SET ${col}=(SELECT ${col} FROM thread_env WHERE thread_id=${id} AND name='TOKEN')
                WHERE thread_id=${target} AND name=${name}`
            }),
          )
          expect((yield* store.getEnv(id, "TOKEN"))?.value).toBe(token)
          yield* rejectsRow(store.getEnv(target, name), [token, key])
        }).pipe(Effect.provide(opened(db, key)))
      }),
    )
  }
})
