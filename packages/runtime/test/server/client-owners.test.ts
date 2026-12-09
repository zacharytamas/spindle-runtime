import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import { keyed } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { query, spindle } from "#runtime/test/cli/processes.ts"
import { appLayer, body, credential, json, open, unauthorized } from "#runtime/test/server/app.ts"
import { leaseTest } from "#runtime/test/server/lease-fixtures.ts"
import { listen, seed } from "#runtime/test/server/live.ts"
import { inMemory, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { openPreLease } from "#runtime/test/store/pre-lease-fixture.ts"
import { bytesOf, opened, randomKey, raw } from "#runtime/test/store/sealed-fixtures.ts"

const forbidden = body("forbidden", "Thread access denied.")
const absent = body("thread_not_found", "Thread not found.")

describe("client key scope", () => {
  for (const scope of ["owner", "admin"] as const) {
    leaseTest(`key add${scope === "admin" ? " --admin" : ""} issues an ${scope} key`, (f) =>
      Effect.gen(function* () {
        const flags = scope === "admin" ? ["--admin"] : []
        const cli = yield* spindle(f.gate, ["key", "add", "writer", ...flags, "--db", f.db])
        expect(yield* cli.exit, cli.err.join("\n")).toBe(0)
        expect(cli.out).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/u)])
        expect(yield* query(f.db, "SELECT * FROM api_keys WHERE name='writer'")).toMatchObject([{ scope }])
      }),
    )
  }

  it.effect("upgrades existing M4 keys to admin and preserves their credentials and revocations", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey()
        yield* Effect.gen(function* () {
          const sql = keyed(yield* SqlClient, bytesOf(key))
          yield* openPreLease
          yield* sql`INSERT INTO api_keys VALUES ('old', 'first-digest', 1, NULL), ('revoked', 'second-digest', 2, 3)`
        }).pipe(Effect.provide(SqliteLive({ filename: db })))
        yield* ThreadStore.pipe(Effect.provide(opened(db, key)))
        expect(yield* raw(db, (sql) => sql`SELECT * FROM api_keys ORDER BY name`)).toEqual([
          { name: "old", hash: "first-digest", created_at: 1, revoked_at: null, scope: "admin" },
          { name: "revoked", hash: "second-digest", created_at: 2, revoked_at: 3, scope: "admin" },
        ])
      }),
    ),
  )

  it.effect("a raw child insert inherits the immediate parent's owner", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      yield* sql`INSERT INTO threads(id, agent_id, arguments, created_at, owner)
        VALUES ('root', 'assistant', '{}', 1, 'key:operator')`
      for (const [id, parent] of [
        ["child", "root"],
        ["grandchild", "child"],
      ] as const) {
        yield* sql`INSERT INTO threads(id, agent_id, arguments, created_at, parent_id)
          VALUES (${id}, 'assistant', '{}', 2, ${parent})`
      }
      expect(yield* sql`SELECT id, owner FROM threads ORDER BY created_at, id`).toEqual([
        { id: "root", owner: "key:operator" },
        { id: "child", owner: "key:operator" },
        { id: "grandchild", owner: "key:operator" },
      ])
    }).pipe(Effect.provide(inMemory)),
  )
})

describe("client thread access", () => {
  leaseTest("CLI owner and admin keys enforce scope on thread reads and package endpoints", (f) =>
    Effect.gen(function* () {
      const cliTree = yield* seed(f)
      const server = yield* listen(f, ["--prefix", "/api"])
      for (const scope of ["owner", "admin"] as const) {
        const flags = scope === "admin" ? ["--admin"] : []
        const issued = yield* spindle(f.gate, ["key", "add", scope, ...flags, "--db", f.db])
        expect(yield* issued.exit, issued.err.join("\n")).toBe(0)
        const headers = { authorization: `Bearer ${issued.out[0]}` }
        const get = (id: string, suffix: string) =>
          Effect.promise((signal) => fetch(`${server.url}/api/threads/${id}${suffix}`, { headers, signal }))
        for (const suffix of ["", "/private"]) {
          const r = yield* get(cliTree, suffix)
          expect.soft(r.status, `${scope} on CLI thread${suffix}`).toBe(scope === "admin" ? 200 : 403)
          if (scope === "owner") {
            expect.soft(yield* json(r)).toEqual(forbidden)
          } else if (suffix === "") {
            expect.soft(yield* json(r)).toMatchObject({ thread: { id: cliTree, user_id: null } })
          }
        }
        if (scope === "owner") {
          yield* query(
            f.db,
            "INSERT INTO threads(id, agent_id, arguments, created_at, owner) VALUES ('mine','assistant','{}',1,'key:owner'), ('theirs','assistant','{}',1,'key:other')",
          )
        }
        for (const id of ["mine", "theirs"]) {
          const allowed = scope === "admin" || id === "mine"
          for (const suffix of ["", "/private"]) {
            const r = yield* get(id, suffix)
            expect.soft(r.status, `${scope} reading ${id}${suffix}`).toBe(allowed ? 200 : 403)
            if (!allowed) {
              expect.soft(yield* json(r)).toEqual(forbidden)
            } else if (suffix === "") {
              expect
                .soft(yield* json(r))
                .toMatchObject({ thread: { id, user_id: id === "mine" ? "key:owner" : "key:other" } })
            } else {
              expect.soft(yield* json(r)).toMatchObject({ threadAccess: true })
            }
          }
          const pub = yield* get(id, "/public")
          expect.soft([pub.status, yield* json(pub)]).toEqual([
            200,
            {
              caller: { id: `key:${scope}`, username: scope, role: "api" },
              threadAccess: allowed,
            },
          ])
        }
      }
    }),
  )

  it.effect("anonymous and URL-only credentials get 401 on both existing and missing thread reads", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const { key, headers } = yield* credential
      for (const id of [app.id, "no-such-thread"]) {
        for (const query of ["", `?access_token=${key}`]) {
          const r = yield* app.send(id + query)
          expect.soft([r.status, yield* json(r)]).toEqual([401, unauthorized])
        }
      }
      const r = yield* app.send("no-such-thread", { headers })
      expect([r.status, yield* json(r)]).toEqual([404, absent])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("purged_at hides a thread from its owner and an admin on runtime and package routes", () =>
    Effect.gen(function* () {
      const app = yield* open()
      const { headers } = yield* credential
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET owner='key:operator', purged_at=123 WHERE id=${app.id}`
      for (const scope of ["owner", "admin"]) {
        yield* sql`UPDATE api_keys SET scope=${scope} WHERE name='operator'`
        for (const suffix of ["", "/private"]) {
          const r = yield* app.send(app.id + suffix, { headers })
          expect.soft([r.status, yield* json(r)]).toEqual([404, absent])
        }
      }
    }).pipe(Effect.provide(appLayer())),
  )
})

describe("status command", () => {
  leaseTest("spindle status prints handoff and unknown stored reason codes verbatim", (f) =>
    Effect.gen(function* () {
      const id = yield* seed(f)
      for (const reason of ["handoff", "vendor.future-Reason"]) {
        yield* query(f.db, "UPDATE threads SET run_state='idle', run_reason=? WHERE id=?", [reason, id])
        const cli = yield* spindle(f.gate, ["status", id, "--db", f.db])
        expect(yield* cli.exit, cli.err.join("\n")).toBe(0)
        expect(cli.out[0]?.split(" ").slice(0, 3)).toEqual(["idle", reason, "since"])
      }
    }),
  )
})
