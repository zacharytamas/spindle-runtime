import { expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect, Fiber, FileSystem } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { gate } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { fixture } from "#runtime/test/cli/chat-process.ts"
import { setupWithPrefix, spindle } from "#runtime/test/cli/processes.ts"
import { invoke, row } from "#runtime/test/execution/tree-fixtures.ts"
import {
  calls,
  childOf,
  delivery,
  fnTool,
  limitText,
  lostText,
  resultText,
  upwardSetup,
  verifyDelivery,
} from "#runtime/test/execution/upward-fixtures.ts"
import { storeAt, storedMessages } from "#runtime/test/store/contract-fixtures.ts"
import { plainSelect, sealedFor } from "#runtime/test/store/env-rows.ts"

const keeper = defineHook({
  id: "learn",
  hook: "after_thread_created",
  execute: async (s) => {
    await s.setEnv("TOKEN", crypto.randomUUID(), { type: "secret" })
  },
})
const tokenOf = (ref: string) =>
  SqlClient.use((sql) =>
    Effect.map(
      plainSelect(sql, ["value"], (r) => r.thread_id === ref && r.name === "TOKEN" && r.type === "secret"),
      (rows) => {
        expect(rows).toHaveLength(1)
        const [row] = rows
        expect.assert(row)
        return row.value
      },
    ),
  )
const clean = (parent: string, ref: string, token: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    for (const rows of [
      yield* sql`SELECT * FROM messages WHERE thread_id=${parent}`,
      yield* sql`SELECT * FROM queue WHERE thread_id=${parent}`,
      yield* sql`SELECT * FROM subagents WHERE reference=${ref}`,
    ]) {
      expect(JSON.stringify(rows)).not.toContain(token)
    }
  })

it.effect(
  "rules 43 to 45 results, paths, provider errors, last replies, notifications and both forms of status redact the child's own token",
  () => {
    let token = ""
    const env = upwardSetup(
      [
        () => calls("finish", { result: token, files: [`/${token}`] }),
        () => ({ reject: new Error(`provider ${token}`) }),
        () => ({ text: token }),
        () => calls("signal", { notify: token, status: token }),
        () => calls("signal", { stop: { notifyParent: token, result: token, status: `label ${token}` } }),
      ],
      { hooks: [keeper], child: { hooks: ["learn"], maxSessionTurns: 1 } },
    )
    return Effect.gen(function* () {
      const parent = yield* env.park
      const sql = yield* SqlClient
      yield* sql`CREATE TEMP TABLE labels_written (ref TEXT,label TEXT)`
      yield* sql`CREATE TEMP TRIGGER label_at_write AFTER UPDATE OF status_text ON subagents WHEN NEW.status_text IS NOT NULL BEGIN INSERT INTO labels_written VALUES (NEW.reference,NEW.status_text); END`
      const expected = []
      const secrets = []
      for (const kind of ["result", "error", "limit", "options"]) {
        const ref = yield* childOf(parent.id)
        yield* invoke(ref, "noop")
        token = yield* tokenOf(ref)
        secrets.push({ ref, token })
        const { outcome } = yield* sendMessage(ref, "go")
        if (kind === "result") {
          expected.push(
            delivery(
              ref,
              resultText(ref, "[redacted]") +
                "\n\nSpindle did not copy /[redacted], because /[redacted] does not exist.",
            ),
          )
        }
        if (kind === "error") {
          expect(outcome?.reason).toBe("step_error")
          expected.push(
            delivery(
              ref,
              expect.stringMatching(
                new RegExp(`^Subagent \\(reference: ${ref}\\) failed:[\\s\\S]*provider \\[redacted\\]$`, "u"),
              ),
            ),
          )
        }
        if (kind === "limit") {
          expected.push(delivery(ref, limitText(ref, "[redacted]")))
        }
        if (kind === "options") {
          expect(yield* sql`SELECT label FROM labels_written WHERE ref=${ref} ORDER BY rowid`).toEqual([
            { label: "[redacted]" },
            { label: "label [redacted]" },
          ])
          expect(yield* sql`SELECT status_text FROM subagents WHERE reference=${ref}`).toEqual([
            { status_text: "label [redacted]" },
          ])
          expected.push(
            delivery(ref, "[redacted]"),
            delivery(ref, "[redacted]"),
            delivery(ref, resultText(ref, "[redacted]")),
          )
        }
        yield* clean(parent.id, ref, token)
      }
      yield* verifyDelivery(parent, expected)
      for (const { ref, token } of secrets) {
        yield* clean(parent.id, ref, token)
      }
    }).pipe(Effect.provide(env.layer))
  },
)

it.effect("rule 43 and decision 7 a failed start redacts a hook id known as a secret only to its child", () => {
  const name = "private_hook_79d"
  const hook = defineHook({
    id: name,
    hook: "after_thread_created",
    execute: async () => {
      throw new Error("untrusted")
    },
  })
  const env = upwardSetup([], { hooks: [hook], child: { hooks: [name] } })
  return Effect.gen(function* () {
    const parent = yield* env.park
    const ref = yield* childOf(parent.id)
    const sql = yield* SqlClient
    yield* sql`INSERT INTO thread_env(thread_id,name,sealed,type)
      VALUES (${ref},'HOOK',${yield* sealedFor(sql, ref, "HOOK", name)},'secret')`
    yield* sendMessage(ref, "go")
    expect((yield* row(ref))?.start_failed_at).toStrictEqual(expect.any(Number))
    yield* clean(parent.id, ref, name)
    yield* verifyDelivery(parent, [
      delivery(
        ref,
        `Subagent (reference: ${ref}) failed to start:\n\nHook [redacted] (after_thread_created) threw an error, so Spindle did not make the change`,
      ),
    ])
    yield* clean(parent.id, ref, name)
  }).pipe(Effect.provide(env.layer))
})

it.effect("rule C9 a secret learned after stopSession in the same callback redacts the result at commit", () => {
  const token = crypto.randomUUID()
  const late = fnTool(async (s) => {
    await s.stopSession({ result: token })
    await s.setEnv("LATE", token, { type: "secret" })
  })
  const env = upwardSetup([calls("late")], { tools: { late } })
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    yield* sendMessage(child, "close")
    expect((yield* row(child))?.run_reason).toBe("state_stop_session")
    yield* clean(parent.id, child, token)
    yield* verifyDelivery(parent, [delivery(child, resultText(child, "[redacted]"))])
    yield* clean(parent.id, child, token)
  }).pipe(Effect.provide(env.layer))
})

it.live(
  "finding 10 another process recovering a child with private model text reports only the fixed diagnostic",
  () =>
    Effect.gen(function* () {
      const { db, gate: dir } = yield* setupWithPrefix("spindle-lost-text-")
      const entered = gate()
      const leave = gate()
      let token = ""
      const env = upwardSetup([() => ({ text: token, ...calls("hold") })], {
        hooks: [keeper],
        child: { hooks: ["learn"] },
        tools: {
          hold: fnTool(async () => {
            entered.release()
            await leave.opened
          }),
        },
        layer: { filename: db },
      })
      yield* Effect.gen(function* () {
        const parent = yield* env.park
        const child = yield* childOf(parent.id)
        yield* invoke(child, "noop")
        token = yield* tokenOf(child)
        const send = yield* Effect.forkScoped(sendMessage(child, "start"))
        yield* Effect.promise(() => entered.opened)
        try {
          expect(
            (yield* storedMessages(child)).messages.some((m) => m.role === "assistant" && m.content === token),
          ).toBe(true)
          const peer = yield* spindle(dir, ["recover", child, "--force", "--db", db])
          expect(yield* peer.exit, peer.err.join("\n")).toBe(0)
          expect((yield* row(child))?.run_reason).toBe("execution_lost")
        } finally {
          leave.release()
        }
        yield* Fiber.await(send)
        yield* clean(parent.id, child, token)
        yield* verifyDelivery(parent, [delivery(child, lostText(child))])
        yield* clean(parent.id, child, token)
      }).pipe(Effect.provide(env.layer))
    }).pipe(Effect.timeout("30 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  35_000,
)

it.live(
  "rule 43 a second process reaching the cap omits a prior process's reply after its secret rotates",
  () =>
    Effect.gen(function* () {
      const { db, at, gate: dir } = yield* setupWithPrefix("spindle-rotate-text-")
      yield* Effect.gen(function* () {
        const { id } = yield* ThreadStore.use((s) => s.createThread({ agentId: "lead" }))
        const child = yield* childOf(id)
        const sql = yield* SqlClient
        yield* sql`UPDATE threads SET agent_id='rotating' WHERE id=${child}`
        const token = "keeper-token-5d2f9e81"
        const fs = yield* FileSystem.FileSystem
        for (const [stage, response] of [
          ["draft", { text: token }],
          ["finish", calls("pass")],
        ] as const) {
          const path = at(`${stage}.json`)
          yield* fs.writeFileString(
            path,
            JSON.stringify({
              responses: [{ text: "parent read the result" }],
              repeat: true,
              byModel: { drafter: { responses: [response] } },
            }),
          )
          const proc = yield* spindle(dir, [
            "send",
            child,
            "-m",
            stage,
            "--dir",
            fixture("subagents"),
            "--script",
            path,
            "--db",
            db,
          ])
          expect(yield* proc.exit, proc.err.join("\n")).toBe(0)
          if (stage === "draft") {
            expect(yield* tokenOf(child)).toBe(token)
            expect(
              (yield* storedMessages(child)).messages.some((m) => m.role === "assistant" && m.content === token),
            ).toBe(true)
            expect(yield* row(child)).toMatchObject({ run_state: "idle", session_turns: 1 })
            const rotated = yield* sealedFor(sql, child, "TOKEN", crypto.randomUUID())
            yield* sql`UPDATE thread_env SET sealed=${rotated} WHERE thread_id=${child} AND name='TOKEN'`
          }
        }
        expect((yield* row(child))?.run_reason).toBe("max_session_turns")
        expect((yield* storedMessages(id)).messages.filter((m) => m.subagent_id === child)).toMatchObject([
          { content: limitText(child), metadata: { subagent_id: child } },
        ])
        yield* clean(id, child, token)
      }).pipe(Effect.provide(storeAt(db)))
    }).pipe(Effect.timeout("30 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  35_000,
)

it.effect("rule 44 notifications and closes retain the originating reference for every child", () => {
  const env = upwardSetup([
    calls("signal", { stop: { notifyParent: "same", result: "same" } }),
    calls("signal", { stop: { notifyParent: "same", result: "same" } }),
  ])
  return Effect.gen(function* () {
    const parent = yield* env.park
    const expected = []
    for (let i = 0; i < 2; i++) {
      const ref = yield* childOf(parent.id)
      yield* sendMessage(ref, "go")
      expected.push(delivery(ref, "same"), delivery(ref, resultText(ref, "same")))
    }
    yield* verifyDelivery(parent, expected)
  }).pipe(Effect.provide(env.layer))
})

it.effect(
  "review finding 1 every upward write redacts a value that another handle of the child classified as secret",
  () => {
    const sample = "sample-data-314159"
    const entered = gate()
    const leave = gate()
    const hold = fnTool(async () => {
      entered.release()
      await leave.opened
    })
    const env = upwardSetup(
      [calls("hold"), calls("update_status", { status: sample }), calls("finish", { result: sample })],
      { tools: { hold } },
    )
    return Effect.gen(function* () {
      const parent = yield* env.park
      const sql = yield* SqlClient
      yield* sql`CREATE TEMP TABLE labels_written (ref TEXT,label TEXT)`
      yield* sql`CREATE TEMP TRIGGER label_at_write AFTER UPDATE OF status_text ON subagents WHEN NEW.status_text IS NOT NULL BEGIN INSERT INTO labels_written VALUES (NEW.reference,NEW.status_text); END`
      // The second handle classifies the value, and the first, which never learned it, sends it up.
      const quiet = yield* childOf(parent.id)
      const first = yield* stateAtRest(quiet)
      const second = yield* stateAtRest(quiet)
      yield* Effect.promise(() => second.setEnv("MARKER", sample, { type: "secret" }))
      yield* Effect.promise(() => first.notifyParent(sample))
      yield* Effect.promise(() => first.setStatus(sample))
      // A run that started before the value was classified labels itself with it and closes with it.
      const busy = yield* childOf(parent.id)
      const run = yield* Effect.forkScoped(sendMessage(busy, "go"))
      yield* Effect.promise(() => entered.opened)
      const other = yield* stateAtRest(busy)
      yield* Effect.promise(() => other.setEnv("MARKER", sample, { type: "secret" }))
      leave.release()
      yield* Fiber.join(run)
      expect(yield* sql`SELECT ref, label FROM labels_written ORDER BY rowid`).toEqual([
        { ref: quiet, label: "[redacted]" },
        { ref: busy, label: "[redacted]" },
      ])
      for (const ref of [quiet, busy]) {
        yield* clean(parent.id, ref, sample)
      }
      yield* verifyDelivery(parent, [delivery(quiet, "[redacted]"), delivery(busy, resultText(busy, "[redacted]"))])
      for (const ref of [quiet, busy]) {
        yield* clean(parent.id, ref, sample)
      }
    }).pipe(Effect.provide(env.layer))
  },
)

it.effect("fix round 2 item 1 a direct close redacts a value whose name the child's own tool declares secret", () => {
  const token = "changed-field-value-27182818"
  let other: ThreadState | undefined
  const close = defineTool({
    description: "Change the field through another handle, then close with its value",
    variables: [{ name: "FIELD", type: "secret", required: false, description: "A declared secret" }],
    execute: async (state) => {
      await other?.setEnv("FIELD", token, { type: "text" })
      await state.stopSession({ result: token })
      return { status: "success", result: "closed" }
    },
  })
  const env = upwardSetup([], { tools: { close } })
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    other = yield* stateAtRest(child)
    expect((yield* invoke(child, "close")).status).toBe("success")
    yield* clean(parent.id, child, token)
    yield* verifyDelivery(parent, [delivery(child, resultText(child, "[redacted]"))])
    yield* clean(parent.id, child, token)
  }).pipe(Effect.provide(env.layer))
})

it.effect("fix round 2 item 1 an upward write redacts a value in the form that the store keeps", () => {
  const written = "lone\uD800surrogate-secret"
  const kept = "lone\uFFFDsurrogate-secret"
  const env = upwardSetup([])
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    const sql = yield* SqlClient
    const first = yield* stateAtRest(child)
    const second = yield* stateAtRest(child)
    // The store keeps the value with U+FFFD in place of its lone surrogate.
    yield* Effect.promise(() => second.setEnv("MARKER", written, { type: "secret" }))
    yield* Effect.promise(() => first.notifyParent(written))
    yield* Effect.promise(() => first.setStatus(written))
    expect(yield* sql`SELECT status_text FROM subagents WHERE reference=${child}`).toEqual([
      { status_text: "[redacted]" },
    ])
    yield* verifyDelivery(parent, [delivery(child, "[redacted]")])
    yield* clean(parent.id, child, kept)
  }).pipe(Effect.provide(env.layer))
})
