import { describe, expect, it } from "@effect/vitest"
import { Clock, Context, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { SqliteLive } from "#platform"
import type { ClientAdmission } from "#runtime/execution/admission.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import type { Registry } from "#runtime/registry/service.ts"
import type { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { appLayer, body, credential, json, open } from "#runtime/test/server/app.ts"
import { sendClient } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { classify, insert } from "#runtime/test/server/message-file-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const internalError = body("internal_error", "Internal server error.")

const admitted = Effect.fn(function* (id: string) {
  const sql = yield* SqlClient
  return {
    queue: yield* sql`SELECT seq FROM queue WHERE thread_id=${id}`,
    messages: yield* sql`SELECT id FROM messages WHERE thread_id=${id}`,
  }
})

// Runs before the supervisor's admission, after the handler has chosen the id, as a concurrent writer could.
const racing = (before: (threadId: string, admission: ClientAdmission) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const supervisor = yield* ThreadSupervisor
    const raced: ThreadSupervisor["Service"] = {
      ...supervisor,
      sendClient: (threadId, admission, options) =>
        Effect.andThen(before(threadId, admission), supervisor.sendClient(threadId, admission, options)),
    }
    return yield* sendClient.pipe(Effect.provideService(ThreadSupervisor, raced))
  })

describe("client send admission", () => {
  // Fix round 1, finding 2: the request's deadline bounds the wait for the write lock, as root creation's does.
  it.live("answers 504 while another connection holds the write lock, admits nothing and restores busy_timeout", () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const app = yield* open({ prefix: "/api", endpointTimeoutMs: 150 })
        const { headers } = yield* credential
        const sql = yield* SqlClient
        yield* sql.unsafe("PRAGMA busy_timeout = 743")
        const lock = Context.get(yield* Layer.build(Layer.fresh(SqliteLive({ filename }))), SqlClient)
        yield* lock.unsafe("BEGIN IMMEDIATE")
        const started = performance.now()
        const r = yield* app
          .call("messages", writeBody("POST", { role: "user", content: "too late" }, headers))
          .pipe(Effect.ensuring(Effect.ignore(lock.unsafe("ROLLBACK"))))
        const elapsed = performance.now() - started
        expect([r.status, yield* json(r)]).toEqual([504, body("endpoint_timeout", "Endpoint timed out.")])
        expect(elapsed).toBeLessThan(450)
        expect(yield* admitted(app.id)).toEqual({ queue: [], messages: [] })
        const [{ timeout } = { timeout: -1 }] = yield* sql<{ timeout: number }>`PRAGMA busy_timeout`
        expect(timeout).toBe(743)
      }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }, { filename }))),
    ),
  )

  // Fix round 1, finding 2: the deadline is read again inside the write transaction, last before the commit.
  it.live("rolls back an admission whose deadline passes inside its transaction", () =>
    Effect.gen(function* () {
      const { id } = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
      const now = yield* Clock.monotonicTimeNanos
      const entry = { kind: "message", message: { role: "user", content: "late" } } as const
      const slow = () => Effect.as(Effect.sleep("40 millis"), { entry, files: [], redact: (text: string) => text })
      const late = yield* Effect.flip(
        RunStore.use((store) =>
          store.admit(id, slow, undefined, external, false, [], false, undefined, {
            at: now + 10_000_000n,
            late: () => "late" as const,
          }),
        ),
      )
      expect(late).toBe("late")
      expect(yield* admitted(id)).toEqual({ queue: [], messages: [] })
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )

  // Fix round 1, finding 3: a classification that commits after the handler chose the id still refuses it.
  it.effect("refuses an id that a setEnv committed after the handler chose it", () =>
    Effect.gen(function* () {
      const context = yield* Effect.context<ThreadSupervisor | Registry | Stores>()
      const app = yield* racing((threadId, admission) =>
        classify(threadId, admission.messageId).pipe(Effect.provideContext(context), Effect.orDie),
      )
      const r = yield* app.post({ role: "user", content: "classified before the commit" })
      expect([r.status, yield* json(r)]).toEqual([500, internalError])
      expect(yield* admitted(app.id)).toEqual({ queue: [], messages: [] })
    }).pipe(Effect.provide(appLayer())),
  )

  // Fix round 1, finding 5: a persisted message that already holds the id refuses the send before any id is promised.
  it.effect("refuses an id that a persisted message already holds", () =>
    Effect.gen(function* () {
      const context = yield* Effect.context<MessageStore>()
      const other = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
      const app = yield* racing((_, admission) =>
        insert(other.id, admission.messageId).pipe(Effect.provideContext(context), Effect.orDie, Effect.asVoid),
      )
      const r = yield* app.post({ role: "user", content: "id already stored" })
      expect([r.status, yield* json(r)]).toEqual([500, internalError])
      expect(yield* admitted(app.id)).toEqual({ queue: [], messages: [] })
    }).pipe(Effect.provide(appLayer())),
  )

  // Fix round 1, Bugbot: a client send clears work_held without overwriting stored tree settings or script_holder.
  it.effect("preserves root tree settings and script_holder while clearing work_held", () =>
    Effect.gen(function* () {
      const app = yield* sendClient
      const sql = yield* SqlClient
      yield* sql`UPDATE threads SET work_held = 1, settings_json = '{"stepCap":4,"local":"1"}',
        settings_seq = 7, script_holder = 'holder-1' WHERE id = ${app.id}`
      const r = yield* app.post({ role: "user", content: "keep settings" })
      expect(r.status).toBe(202)
      const [row] = yield* sql<{
        work_held: number
        settings_json: string | null
        settings_seq: number | null
        script_holder: string | null
      }>`SELECT work_held, settings_json, settings_seq, script_holder FROM threads WHERE id = ${app.id}`
      expect(row).toEqual({
        work_held: 0,
        settings_json: '{"stepCap":4,"local":"1"}',
        settings_seq: 7,
        script_holder: "holder-1",
      })
    }).pipe(Effect.provide(appLayer())),
  )
})
