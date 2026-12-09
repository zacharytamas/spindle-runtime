import { describe, expect, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { Base64 } from "effect/encoding"
import { z } from "zod"
import { PlatformLive } from "#platform"
import { exists, query, setup, until } from "#runtime/test/cli/processes.ts"
import { json, missing } from "#runtime/test/server/app.ts"
import { conflict, gone, payload, posted, requestCipher, seedPending } from "#runtime/test/server/bootstrap-fixtures.ts"
import { keyCommand, listen, seed, shutdown } from "#runtime/test/server/live.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"
import { suiteEnv } from "#runtime/test/store/env-rows.ts"

type Boundary = "before-commit" | "after-commit" | "hook-entry"
const preload = decodeURIComponent(
  new URL("../../../conformance/fixtures/endpoints/bootstrap-crash.mjs", import.meta.url).pathname,
)
const prepare = Effect.fn(function* () {
  const files = yield* setup
  const parent = yield* seed(files, "bootstrap_parent")
  const key = yield* keyCommand(files, "add")
  expect(yield* key.exit, key.err.join("\n")).toBe(0)
  expect.assert(key.out[0])
  const headers = { authorization: `Bearer ${key.out[0]}` }
  const row = yield* seedPending(parent).pipe(Effect.provide(storeAt(files.db)))
  return { files, parent, headers, row }
})
type Prepared = Effect.Success<ReturnType<typeof prepare>>

const childRows = ({ files, parent }: Prepared) =>
  query(
    files.db,
    `SELECT t.id,t.initialized_at,t.start_failed_at,s.reference,
     EXISTS(SELECT 1 FROM queue q WHERE q.thread_id=t.id AND q.wake=1 AND q.disposition='pending') AS wake,
     EXISTS(SELECT 1 FROM messages m WHERE m.thread_id=t.id AND m.role='user' AND m.content='original topic') AS taken
     FROM threads t LEFT JOIN subagents s ON s.reference=t.id WHERE t.parent_id=?`,
    [parent],
  )
const saved = ({ files, row }: Prepared) =>
  query(files.db, "SELECT status,sealed_values FROM env_requests WHERE id=?", [row.id])

const killAt = Effect.fn(function* (test: Prepared, boundary: Boundary) {
  const { files, parent, row, headers } = test
  const server = yield* listen(files, [], {
    ...(boundary === "hook-entry" ? {} : { preload }),
    env: {
      SPINDLE_TEST_BOOTSTRAP_BOUNDARY: boundary,
      SPINDLE_TEST_BOOTSTRAP_PARENT: parent,
      SPINDLE_TEST_BOOTSTRAP_ID: row.id,
    },
  })
  const outcome = yield* Effect.promise(async () => {
    try {
      const r = await fetch(
        `${server.url}/threads/${parent}/variables/${row.id}`,
        posted(headers, { BOOT_VALUE: crypto.randomUUID() }),
      )
      await r.arrayBuffer()
      return `HTTP ${r.status}`
    } catch {
      return "disconnected"
    }
  })
  if (outcome === "HTTP 201" && boundary === "hook-entry") {
    yield* until("the parent creation hook", exists(files.at(boundary)))
  }
  const reached = yield* exists(files.at(boundary))
  // Even a build that ignores the request gets killed and reopened; check its durable result independently.
  if (!reached) {
    yield* server.cli.signal("SIGKILL")
  }
  expect(yield* server.cli.exit).toBe(-1)
  return { reached, outcome }
})

const recovered = Effect.fn(function* (test: Prepared, committed: boolean) {
  const { files, parent, row, headers } = test
  const atDeath = yield* saved(test)
  const before = yield* childRows(test)
  const restart = yield* listen(files)
  expect(atDeath).toEqual([{ status: committed ? "consumed" : "pending", sealed_values: null }])
  if (committed) {
    expect(before).toHaveLength(1)
    const [child] = before
    expect.assert(child && child.id === child.reference && child.start_failed_at === null)
    expect(child.wake === 1 || child.taken === 1).toBe(true)
  } else {
    expect(before).toStrictEqual([])
  }
  const path = `variables/${row.id}`
  const post = yield* restart.call(parent, path, posted(headers, { BOOT_VALUE: crypto.randomUUID() }))
  expect(yield* childRows(test), "children after the retry in a fresh server").toHaveLength(1)
  expect(post.status).toBe(committed ? 409 : 201)
  if (committed) {
    expect(yield* json(post)).toStrictEqual(conflict)
  }
  // A child that already took the entry before the kill has discharged its wake. Recovery must not rerun it.
  if (before[0]?.taken !== 1) {
    yield* until(
      "the recovered child to process its original first message",
      Effect.map(
        query(
          files.db,
          `SELECT m.content FROM messages m JOIN threads t ON t.id=m.thread_id
      WHERE t.parent_id=? AND m.role='assistant' AND m.content='ack: original topic'`,
          [parent],
        ),
        (r) => r.length === 1,
      ),
    )
  }
  yield* shutdown(restart.cli, files.db)
  expect(yield* saved(test)).toEqual([{ status: "consumed", sealed_values: null }])
  const after = yield* childRows(test)
  expect(after).toHaveLength(1)
  expect(after[0]).toMatchObject({ taken: 1, wake: 0, reference: committed ? before[0]?.id : expect.any(String) })
  expect(
    yield* query(
      files.db,
      `SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND role='user' AND content='original topic'`,
      [after[0]?.id],
    ),
  ).toEqual([{ n: 1 }])
})

describe("bootstrap recovery", () => {
  for (const boundary of ["before-commit", "after-commit", "hook-entry"] as const) {
    it.live(
      `recovers exactly one boot across serve death at ${boundary}`,
      () =>
        Effect.gen(function* () {
          const test = yield* prepare()
          const { outcome, reached } = yield* killAt(test, boundary)
          const before = yield* childRows(test)
          yield* recovered(test, boundary !== "before-commit")
          if (boundary === "after-commit") {
            expect(before).toEqual([
              {
                id: expect.any(String),
                reference: expect.any(String),
                initialized_at: null,
                start_failed_at: null,
                wake: 1,
                taken: 0,
              },
            ])
          }
          if (boundary !== "hook-entry") {
            expect(outcome).toBe("disconnected")
          }
          expect(reached, "serve reached the armed crash boundary").toBe(true)
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      45_000,
    )
  }
})

describe("bootstrap lifetime on disk", () => {
  it.live(
    "a restarted server expires the original deadline and discards the staged ciphertext",
    () =>
      Effect.gen(function* () {
        const test = yield* prepare()
        const { files, row, parent, headers } = test
        const key = Result.getOrThrow(Base64.decode(suiteEnv.SPINDLE_ENCRYPTION_KEY))
        const sealed = yield* Effect.promise(async () =>
          (await requestCipher(row.id, key)).seal({ BOOT_VALUE: crypto.randomUUID() }),
        )
        yield* query(files.db, "UPDATE env_requests SET sealed_values=? WHERE id=?", [sealed, row.id])
        const first = yield* listen(files)
        const path = `variables/${row.id}`
        const before = yield* first.call(parent, path, { headers })
        yield* first.cli.signal("SIGKILL")
        expect(yield* first.cli.exit).toBe(-1)
        const early = yield* listen(files, [], { clockShiftMs: 43_200_000 })
        const stillPending = yield* early.call(parent, path, { headers })
        const earlyRow = yield* query(files.db, "SELECT status,expires_at,sealed_values FROM env_requests WHERE id=?", [
          row.id,
        ])
        yield* shutdown(early.cli, files.db)
        const restart = yield* listen(files, [], { clockShiftMs: 2 * 86_400_000 })
        const after = yield* restart.call(parent, path, { headers })
        const post = yield* restart.call(parent, path, posted(headers, { BOOT_VALUE: crypto.randomUUID() }))
        expect(yield* saved(test)).toEqual([{ status: "expired", sealed_values: null }])
        expect(earlyRow).toEqual([{ status: "pending", expires_at: row.expires_at, sealed_values: sealed }])
        for (const response of [before, stillPending]) {
          expect([response.status, yield* json(response)]).toStrictEqual([
            200,
            { required: ["BOOT_VALUE"], missing: [] },
          ])
        }
        expect([after.status, yield* json(after), post.status, yield* json(post)]).toStrictEqual([
          404,
          missing,
          410,
          gone,
        ])
        expect(yield* childRows(test)).toStrictEqual([])
        yield* shutdown(restart.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
})

describe("serve bootstrap options", () => {
  it.live(
    "accepts --env-request-ttl and persists the lifetime of a refused create in seconds",
    () =>
      Effect.gen(function* () {
        const { files, parent, headers } = yield* prepare()
        const server = yield* listen(files, ["--env-request-ttl", "12.345"])
        const create = yield* server.call(parent, "bootstrap-create", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(payload()),
        })
        const result = z
          .object({
            error_code: z.literal("subagent_env_required"),
            error_data: z.object({ requestId: z.string().min(1) }),
          })
          .parse(yield* json(create))
        expect(
          yield* query(files.db, "SELECT expires_at-created_at AS ttl FROM env_requests WHERE id=?", [
            result.error_data.requestId,
          ]),
        ).toEqual([{ ttl: 12_345_000 }])
        yield* shutdown(server.cli, files.db)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )
})
