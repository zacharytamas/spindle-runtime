import { expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook } from "@standardagents/spec"
import { Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { gate } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { admitEntry, drainEntries, settleRun } from "#runtime/scripts/store-fixtures.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { fixture } from "#runtime/test/cli/chat-process.ts"
import { exists, query, setupWithPrefix, spawn, spindle, threadIn, touch, until } from "#runtime/test/cli/processes.ts"
import { invoke, row, settled } from "#runtime/test/execution/tree-fixtures.ts"
import {
  calls,
  childOf,
  delivery,
  failedText,
  fnTool,
  limitText,
  lostText,
  pending,
  resultText,
  upwardSetup,
  verifyDelivery,
} from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, storeAt, storedMessages, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

it.effect("rules 5 and 38 bound, programmatic and empty successes each enqueue their own result", () => {
  const env = upwardSetup([
    calls("finish", { result: "done" }),
    calls("signal", { stop: { result: "r" } }),
    calls("finish"),
  ])
  return Effect.gen(function* () {
    const parent = yield* env.park
    const expected = []
    for (const [reason, result] of [
      ["session_stop", "done"],
      ["state_stop_session", "r"],
      ["session_stop", ""],
    ] as const) {
      const child = yield* childOf(parent.id)
      yield* sendMessage(child, "finish")
      expect(yield* row(child)).toMatchObject({ session_id: null, run_reason: reason })
      expected.push(delivery(child, resultText(child, result)))
    }
    yield* verifyDelivery(parent, expected)
  }).pipe(Effect.provide(env.layer))
})
it.effect("rules 5 and 38 a bound failure, a provider error and invalid stored history each deliver a failure", () => {
  const env = upwardSetup([
    calls("give_up", { reason: "no result" }),
    { reject: new Error("service unavailable") },
    {
      toolCalls: [
        { name: "noop", arguments: {} },
        { name: "break_history", arguments: {} },
      ],
    },
  ])
  return Effect.gen(function* () {
    const parent = yield* env.park
    const expected = []
    for (const [reason, body] of [
      ["session_fail", "no result"],
      ["step_error", "service unavailable"],
      ["fatal_error", "Invalid model request: missing tool result at end of history"],
    ] as const) {
      const child = yield* childOf(parent.id)
      const res = yield* sendMessage(child, "attempt")
      expect(yield* row(child)).toMatchObject({ run_reason: reason, session_id: null })
      if (reason === "step_error") expect(res.outcome?.error?.message).toContain(body)
      if (reason === "fatal_error") expect(res.outcome?.error?.message).toBe(body)
      expected.push(
        delivery(child, failedText(child, reason === "step_error" ? (res.outcome?.error?.message ?? body) : body)),
      )
    }
    yield* verifyDelivery(parent, expected)
  }).pipe(Effect.provide(env.layer))
})
it.effect(
  "rules 5 and 38 the turn limit quotes only the closing flow's own nonempty side A reply, preserving NUL",
  () => {
    const env = upwardSetup(
      [
        { text: "draft\u0000tail" },
        calls("pass"),
        { text: "old" },
        calls("pass"),
        { text: "old" },
        calls("pass"),
        calls("pass"),
      ],
      { child: { maxSessionTurns: 1, sideA: { prompt: "worker", stopTool: "pass", stopOnResponse: true } } },
    )
    return Effect.gen(function* () {
      const parent = yield* env.park
      const sql = yield* SqlClient
      const expected = []
      for (const which of ["draft", "empty", "prior session", "prior flow", "human"]) {
        const child = yield* childOf(parent.id)
        if (which === "prior flow") {
          // Both flows belong to the same two-turn session.
          yield* sql`UPDATE threads SET agent_id='two_turns' WHERE id=${child}`
          yield* sendMessage(child, "first")
          expect((yield* row(child))?.session_id).toEqual(expect.any(String))
        }
        if (which === "prior session") {
          yield* sendMessage(child, "first")
          expected.push(delivery(child, limitText(child, "old")))
        }
        if (which === "human") yield* sql`UPDATE threads SET agent_id='human_first' WHERE id=${child}`
        yield* sendMessage(child, "human answer")
        expect((yield* row(child))?.run_reason).toBe("max_session_turns")
        expected.push(delivery(child, limitText(child, which === "draft" ? "draft\u0000tail" : "")))
      }
      yield* verifyDelivery(parent, expected)
    }).pipe(
      Effect.provide(
        makeLayer({
          ...env.setup,
          agents: [
            ...(env.setup.agents ?? []),
            defineAgent({
              name: "two_turns",
              maxSessionTurns: 2,
              sideA: { prompt: "worker", stopOnResponse: true, stopTool: "pass" },
              sideB: { human: true },
            }),
            defineAgent({
              name: "human_first",
              maxSessionTurns: 1,
              sideA: { human: true },
              sideB: { prompt: "worker", stopTool: "pass" },
            }),
          ],
        }),
      ),
    )
  },
)

const orphan = (child: string, holder: string, flowId: string) =>
  Effect.gen(function* () {
    yield* admitEntry(child, { kind: "message", message: { role: "user", content: "taken" } }, { holder, flowId })
    expect(yield* drainEntries(child, flowId)).toHaveLength(1)
  })
it.effect(
  "rule 38 explicit closes, recovery and start failure leave the parent untouched except for an explicit notification",
  () => {
    const hook = defineHook({
      id: "broken",
      hook: "after_thread_created",
      execute: async () => {
        throw new Error("broken")
      },
    })
    const env = upwardSetup(
      [
        calls("finish"),
        calls("signal", { stop: { result: "private" } }),
        calls("give_up", { reason: "no" }),
        { reject: new Error("failure") },
        {
          toolCalls: [
            { name: "noop", arguments: {} },
            { name: "break_history", arguments: {} },
          ],
        },
        calls("signal", { stop: { notifyParent: "n" } }),
      ],
      { hooks: [hook] },
    )
    return Effect.gen(function* () {
      const parent = yield* env.park
      const since = (yield* row(parent.id))?.run_since
      const runs = yield* RunStore,
        sql = yield* SqlClient
      for (const mode of ["finish", "programmatic", "give up", "provider", "fatal", "limit", "lost", "start"]) {
        const child = yield* childOf(parent.id, "explicit")
        if (mode === "lost" || mode === "limit") {
          yield* orphan(child, "foreign", mode)
          if (mode === "lost") yield* runs.recoverThread(child, true)
          else
            yield* settleRun(child, { holder: "foreign", flowId: mode }, { state: "idle", reason: "max_session_turns" })
        } else {
          if (mode === "start") yield* sql`UPDATE threads SET agent_id='broken' WHERE id=${child}`
          yield* sendMessage(child, "go")
        }
        expect(yield* pending(parent.id)).toEqual([])
      }
      expect((yield* row(parent.id))?.run_since).toBe(since)
      expect((yield* storedMessages(parent.id)).messages.filter((m) => m.subagent_id)).toEqual([])
      const child = yield* childOf(parent.id, "explicit")
      yield* sendMessage(child, "notify")
      yield* verifyDelivery(parent, [delivery(child, "n")])
    }).pipe(
      Effect.provide(
        makeLayer({
          ...env.setup,
          agents: [
            ...(env.setup.agents ?? []),
            defineAgent({ name: "broken", hooks: ["broken"], sideA: { prompt: "worker" }, sideB: { human: true } }),
          ],
        }),
      ),
    )
  },
)
it.effect("rule 1 each pause keeps its session open and only the later close delivers", () => {
  const env = upwardSetup(Array.from({ length: 5 }, () => calls("finish")))
  return Effect.gen(function* () {
    const parent = yield* env.park
    const paused = []
    for (const reason of ["stop_on_response", "awaiting_human", "handler_idle", "max_total_steps", "aborted"]) {
      const child = yield* childOf(parent.id)
      paused.push(child)
      yield* orphan(child, "holder", reason)
      yield* settleRun(child, { holder: "holder", flowId: reason }, { state: "idle", reason })
      expect(yield* row(child)).toMatchObject({ session_id: expect.any(String), run_reason: reason })
    }
    expect(yield* pending(parent.id)).toEqual([])
    for (const child of paused) yield* sendMessage(child, "close")
    yield* verifyDelivery(
      parent,
      paused.map((c) => delivery(c, resultText(c))),
    )
  }).pipe(Effect.provide(env.layer))
})
const holdClose = (child: () => string, arrived: ReturnType<typeof gate>, release: ReturnType<typeof gate>) =>
  Layer.effect(
    RunStore,
    RunStore.use((store) =>
      Effect.succeed({
        ...store,
        settle: (...args: Parameters<typeof store.settle>) =>
          Effect.gen(function* () {
            if (args[0] === child() && args[2].reason === "session_stop") {
              arrived.release()
              yield* Effect.promise(() => release.opened)
            }
            return yield* store.settle(...args)
          }),
      }),
    ),
  )
for (const order of [
  [0, 1],
  [1, 0],
] as const) {
  it.effect(`rule 38a child ${order[0] + 1} closes first and the parent takes both children in commit order`, () =>
    withDatabaseFile((file) => {
      const trial = upwardSetup([], { layer: { filename: file } })
      return Effect.gen(function* () {
        const parent = yield* trial.park
        const children = [yield* childOf(parent.id), yield* childOf(parent.id)] as const
        const gates = [gate(), gate()] as const
        const writers = []
        try {
          for (const i of [0, 1] as const) {
            const ref = children[i],
              arrived = gate()
            const worker = upwardSetup([calls("finish", { result: ref })], {
              layer: {
                stores: Layer.provideMerge(
                  holdClose(() => ref, arrived, gates[i]),
                  storeAt(file),
                ),
              },
            })
            writers.push(yield* Effect.forkScoped(sendMessage(ref, "finish").pipe(Effect.provide(worker.layer))))
            yield* Effect.promise(() => arrived.opened)
          }
          for (const i of order) {
            gates[i].release()
            const writer = writers[i]
            expect.assert(writer)
            expect((yield* Fiber.join(writer)).outcome?.reason).toBe("session_stop")
          }
        } finally {
          for (const ready of gates) ready.release()
        }
        yield* verifyDelivery(
          parent,
          order.map((i) => delivery(children[i], resultText(children[i], children[i]))),
        )
        expect(
          (yield* storedMessages(parent.id)).messages.filter((m) => m.subagent_id).map((m) => m.subagent_id),
        ).toEqual(order.map((i) => children[i]))
      }).pipe(Effect.provide(trial.layer))
    }),
  )
}
it.effect("rule 39 the same close commits for live and terminated parents and delivers only to the live parent", () => {
  const env = upwardSetup([calls("finish"), calls("finish")])
  return Effect.gen(function* () {
    const live = yield* env.park,
      other = yield* childOf(live.id)
    const { id } = yield* createThread("assistant"),
      child = yield* childOf(id)
    // A database written before cascade termination can still contain this live child.
    yield* SqlClient.use((sql) => sql`UPDATE threads SET terminated_at=1 WHERE id=${id}`)
    yield* sendMessage(child, "finish")
    expect(yield* row(child)).toMatchObject({ session_id: null, run_reason: "session_stop" })
    expect(yield* pending(id)).toEqual([])
    expect((yield* storedMessages(id)).messages).toEqual([])
    yield* sendMessage(other, "finish")
    expect(yield* row(other)).toMatchObject({ session_id: null, run_reason: "session_stop" })
    yield* verifyDelivery(live, [delivery(other, resultText(other))])
  }).pipe(Effect.provide(env.layer))
})
it.effect(
  "decision 4 forced and dead-holder recovery deliver one fixed lost result only for a participating flow",
  () => {
    const env = upwardSetup([])
    return Effect.gen(function* () {
      const parent = yield* env.park,
        runs = yield* RunStore
      const expected = []
      const sql = yield* SqlClient
      for (const how of ["force", "dead", "direct"]) {
        const id = yield* childOf(parent.id)
        yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${id}`
        if (how === "direct") {
          yield* orphan(id, "dead", "previous")
          yield* settleRun(id, { holder: "dead", flowId: "previous" }, { state: "idle", reason: "stop_on_response" })
          yield* runs.claimDirect(id, { holder: "dead", flowId: "direct" }, external)
        } else yield* orphan(id, "dead", how)
        if (how === "dead") yield* TestClock.adjust("250 millis")
        else yield* runs.recoverThread(id, true)
        expect((yield* row(id))?.run_reason).toBe("execution_lost")
        if (how !== "direct") expected.push(delivery(id, lostText(id)))
      }
      yield* verifyDelivery(parent, expected)
    }).pipe(Effect.provide(env.layer))
  },
)
it.effect(
  "decision 7 each failed start reports once under implicit, clears the parent's mark and stays silent under explicit",
  () => {
    const hook = defineHook({
      id: "broken_start",
      hook: "after_thread_created",
      execute: async () => {
        throw new Error("private detail")
      },
    })
    const env = upwardSetup([], { hooks: [hook], child: { hooks: ["broken_start"] } })
    return Effect.gen(function* () {
      const parent = yield* env.park,
        sql = yield* SqlClient
      yield* sql`UPDATE threads SET start_failed_at=1 WHERE id=${parent.id}`
      const child = yield* childOf(parent.id),
        other = yield* childOf(parent.id, "explicit")
      for (const ref of [child, child, other]) {
        yield* sendMessage(ref, "try")
        expect((yield* row(ref))?.start_failed_at).toEqual(expect.any(Number))
      }
      expect((yield* row(parent.id))?.start_failed_at).toBeNull()
      const failure = delivery(
        child,
        `Subagent (reference: ${child}) failed to start:\n\nHook broken_start (after_thread_created) threw an error, so Spindle did not make the change`,
      )
      yield* verifyDelivery(parent, [failure, failure])
    }).pipe(Effect.provide(env.layer))
  },
)
it.effect("rule 38 a nonblocking handler child delivers the result of stopSession", () => {
  const env = upwardSetup([], {
    child: { sideA: { handler: "report" } },
    handlers: {
      report: defineHandler({
        execute: async (s, m) => {
          await s.stopSession({ result: `handled ${m.content}` })
        },
      }),
    },
  })
  return Effect.gen(function* () {
    const parent = yield* env.park,
      child = yield* childOf(parent.id)
    yield* sendMessage(child, "request")
    expect((yield* row(child))?.run_reason).toBe("state_stop_session")
    yield* verifyDelivery(parent, [delivery(child, resultText(child, "handled request"))])
  }).pipe(Effect.provide(env.layer))
})
it.effect("rule 39 the attachment note names the child file without copying it to the parent", () => {
  const env = upwardSetup([calls("finish", { files: ["/a.txt"] })])
  return Effect.gen(function* () {
    const parent = yield* env.park,
      child = yield* childOf(parent.id),
      sql = yield* SqlClient
    yield* sendMessage(child, "return the file")
    expect(yield* sql`SELECT * FROM files WHERE thread_id=${parent.id}`).toEqual([])
    yield* verifyDelivery(parent, [
      delivery(
        child,
        resultText(child) +
          "\n\nSpindle did not copy /a.txt, because this version does not copy files between threads.",
      ),
    ])
  }).pipe(Effect.provide(env.layer))
})
it.effect("rule 1 a direct tool can report a result from an idle child with no session", () => {
  const env = upwardSetup([])
  return Effect.gen(function* () {
    const parent = yield* env.park,
      child = yield* childOf(parent.id)
    expect((yield* row(child))?.session_id).toBeNull()
    expect((yield* invoke(child, "signal", { stop: { result: "x" } })).status).toBe("success")
    yield* verifyDelivery(parent, [delivery(child, resultText(child, "x"))])
  }).pipe(Effect.provide(env.layer))
})

function routingFixture() {
  const received: string[] = []
  // Which side has the turn when the parent stores a child's delivery, which is the side that took the queue entry.
  const takenBy: Array<string | undefined> = []
  const handler = defineHandler({
    execute: async (_s, m) => {
      if (m.content) received.push(m.content)
    },
  })
  const taker = defineHook({
    id: "taker",
    hook: "after_create_message",
    execute: async (s, m) => {
      if (m.content?.startsWith("Subagent (reference:")) takenBy.push(s.execution?.currentSide)
    },
  })
  const env = upwardSetup([calls("finish", { result: "side B" })], {
    handlers: { receive: handler },
    hooks: [taker],
    setup: {
      agent: {
        hooks: ["taker"],
        sideA: { prompt: "assistant", subagents: [{ agent: "asker", as: "other" }] },
        sideB: { handler: "receive", subagents: [{ agent: "asker" }] },
      },
    },
  })
  return { ...env, received, takenBy }
}
it.effect("rule 22 a child owned by side B delivers in the assistant role to the parent's handler", () => {
  const env = routingFixture()
  return Effect.gen(function* () {
    const parent = yield* env.park,
      child = yield* childOf(parent.id, "implicit", "b")
    yield* sendMessage(child, "finish")
    yield* verifyDelivery(parent, [delivery(child, resultText(child, "side B"), "assistant")])
    expect(env.received).toContain(resultText(child, "side B"))
  }).pipe(Effect.provide(env.layer))
})
it.effect(
  "specification:threads/messages:5199f30e side B handles its delivery even if provenance is missing or names side A",
  () =>
    Effect.gen(function* () {
      for (const rewrite of ["remove", "replace"]) {
        const env = routingFixture()
        yield* Effect.gen(function* () {
          const parent = yield* env.park,
            child = yield* childOf(parent.id, "implicit", "b"),
            decoy = yield* childOf(parent.id, "explicit", "a")
          const sql = yield* SqlClient
          yield* sendMessage(child, "close")
          const entries = yield* pending(parent.id),
            entry = entries[0]
          expect(entries).toMatchObject([delivery(child, resultText(child, "side B"), "assistant")])
          expect.assert(entry)
          if (rewrite === "remove")
            yield* sql`UPDATE queue SET payload=json_remove(payload,'$.metadata.subagent_id','$.subagent_id') WHERE seq=${entry.seq}`
          else
            yield* sql`UPDATE queue SET payload=json_set(payload,'$.metadata.subagent_id',${decoy},'$.subagent_id',${decoy}) WHERE seq=${entry.seq}`
          yield* parent.resume
          expect(env.takenBy, `side that took the ${rewrite} entry`).toEqual(["b"])
          expect(env.received.filter((c) => c === resultText(child, "side B"))).toHaveLength(1)
          expect(
            yield* sql`SELECT role FROM messages WHERE thread_id=${parent.id} AND admission_seq=${entry.seq}`,
          ).toEqual([{ role: "assistant" }])
        }).pipe(Effect.provide(env.layer))
      }
    }),
)
it.effect("rule 23 the originating reference survives redaction of its key and its value", () => {
  const env = upwardSetup([calls("finish")])
  return Effect.gen(function* () {
    const parent = yield* env.park,
      child = yield* childOf(parent.id),
      s = yield* stateAtRest(child)
    for (const [k, v] of [
      ["KEY", "subagent_id"],
      ["OTHER", "forwarded_from"],
      ["REF", child],
    ] as const)
      yield* Effect.promise(() => s.setEnv(k, v, { type: "secret" }))
    yield* sendMessage(child, "finish")
    const contents = resultText("[redacted]")
    yield* verifyDelivery(parent, [delivery(child, contents)])
  }).pipe(Effect.provide(env.layer))
})
it.effect("rule 23 relayed provenance replaces a conflicting forwarded_from before redacting caller metadata", () => {
  const env = upwardSetup([{ text: "got the message" }])
  return Effect.gen(function* () {
    const parent = yield* env.park,
      child = yield* childOf(parent.id)
    const root = yield* stateAtRest(parent.id)
    yield* Effect.promise(() => root.setEnv("OTHER", "forwarded_from", { type: "secret" }))
    const fresh = yield* stateAtRest(parent.id)
    const handle = yield* Effect.promise(() => fresh.getChildThread(child))
    expect.assert(handle)
    yield* Effect.promise(() =>
      handle.queueMessage({ role: "user", content: "conflict", metadata: { forwarded_from: "x" } }),
    )
    yield* settled(child)
    const message = (yield* storedMessages(child)).messages.find((m) => m.content === "conflict")
    expect(message?.metadata).toEqual({ forwarded_from: parent.id })
  }).pipe(Effect.provide(env.layer))
})
it.effect(
  "specification:subagents:f90a913f and infrastructure:runtime:86cae814 a delivered close keeps the child reusable with its original history",
  () => {
    const cases = [
      { reason: "session_stop", response: calls("finish"), failed: false },
      { reason: "state_stop_session", response: calls("signal", { stop: { result: "saved" } }), failed: false },
      { reason: "session_fail", response: calls("give_up"), failed: true },
      { reason: "step_error", response: { reject: new Error("unavailable") }, failed: true },
      {
        reason: "fatal_error",
        response: {
          toolCalls: [
            { name: "noop", arguments: {} },
            { name: "break_history", arguments: {} },
          ],
        },
        failed: true,
      },
      { reason: "max_session_turns", response: { text: "draft" }, failed: false },
    ]
    const env = upwardSetup(
      cases.flatMap((c) => [
        ...(c.reason === "max_session_turns" ? [{ text: "first turn" }] : []),
        c.response,
        { text: "again" },
      ]),
      { child: { maxSessionTurns: 2 } },
    )
    return Effect.gen(function* () {
      const parent = yield* env.park,
        sql = yield* SqlClient
      const expected = []
      yield* sql`CREATE TEMP TABLE sessions_opened(child TEXT, session TEXT)`
      yield* sql`CREATE TEMP TRIGGER record_open AFTER UPDATE OF session_id ON threads WHEN NEW.session_id IS NOT NULL AND OLD.session_id IS NOT NEW.session_id BEGIN INSERT INTO sessions_opened VALUES (NEW.id,NEW.session_id); END`
      for (const { reason, failed } of cases) {
        const child = yield* childOf(parent.id)
        if (reason === "max_session_turns") yield* sendMessage(child, "take the first turn")
        yield* sendMessage(child, "first")
        expect(yield* row(child)).toMatchObject({ terminated_at: null, session_id: null, run_reason: reason })
        expect((yield* stateAtRest(parent.id)).children.find((c) => c.reference === child)?.status).toBe(
          failed ? "failed" : "idle",
        )
        expected.push(delivery(child, expect.stringContaining(`Subagent (reference: ${child})`)))
        // Retain the exact message ids when this closed child opens its next session.
        const history = (yield* storedMessages(child)).messages.map((m) => m.id)
        expect(
          yield* Effect.promise(() =>
            parent.state.invokeTool("subagent_message", { agent: "asker", reference: child, content: "again" }),
          ),
        ).toMatchObject({ status: "success" })
        yield* settled(child)
        const sessions = yield* sql<{
          session: string
        }>`SELECT session FROM sessions_opened WHERE child=${child} ORDER BY rowid`
        expect(sessions).toHaveLength(2)
        expect(sessions[0]?.session).not.toBe(sessions[1]?.session)
        expect((yield* row(child))?.session_id).toBe(sessions[1]?.session)
        expect((yield* storedMessages(child)).messages.slice(0, history.length).map((m) => m.id)).toEqual(history)
      }
      yield* verifyDelivery(parent, expected)
    }).pipe(Effect.provide(env.layer))
  },
)
it.effect("decision 6 only a close which enqueues a delivery wakes a parent with pre-existing work", () => {
  return Effect.gen(function* () {
    for (const mode of ["explicit", "implicit"] as const) {
      const lead = new ScriptedProvider([{ text: "parent ran" }]),
        env = upwardSetup([calls("finish")], { setup: { provider: lead } })
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant"),
          child = yield* childOf(id, mode),
          sql = yield* SqlClient
        yield* sql`CREATE TEMP TABLE parent_claims(id TEXT)`
        yield* sql`CREATE TEMP TRIGGER count_claims AFTER UPDATE OF flow_id ON threads WHEN OLD.flow_id IS NULL AND NEW.flow_id IS NOT NULL BEGIN INSERT INTO parent_claims VALUES (NEW.id); END`
        yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake) VALUES (${id},'message','{"role":"user","content":"earlier"}',0,1)`
        yield* sendMessage(child, "finish")
        yield* settled(id)
        expect(yield* sql`SELECT id FROM parent_claims WHERE id=${id}`).toHaveLength(mode === "implicit" ? 1 : 0)
        expect(lead.requests).toHaveLength(mode === "implicit" ? 1 : 0)
      }).pipe(Effect.provide(env.layer))
    }
  })
})
for (const direct of [false, true]) {
  it.effect(
    `decision 7 an initialized child with broken setup fails once across ten polls on ${direct ? "direct restart" : "wake admission"}`,
    () => {
      const held = gate(),
        release = gate()
      const env = upwardSetup([{ text: "ready" }], {
        tools: {
          hold: fnTool(async () => {
            held.release()
            await release.opened
          }),
        },
        setup: { provider: new ScriptedProvider(Array.from({ length: 12 }, () => ({ text: "parent ready" }))) },
      })
      const broken = defineAgent({ name: "bad_peer", sideA: { prompt: "worker" }, sideB: { prompt: "removed" } })
      return Effect.gen(function* () {
        const { id } = yield* createThread("assistant"),
          child = yield* childOf(id),
          sql = yield* SqlClient
        yield* sendMessage(child, "initialize")
        expect((yield* row(child))?.initialized_at).toEqual(expect.any(Number))
        const running = direct ? yield* Effect.forkScoped(invoke(child, "hold")) : undefined
        if (running) yield* Effect.promise(() => held.opened)
        yield* sql`CREATE TEMP TABLE starts(id TEXT)`
        yield* sql`CREATE TEMP TRIGGER count_starts AFTER UPDATE OF flow_id ON threads WHEN NEW.flow_id IS NOT NULL AND OLD.flow_id IS NOT NEW.flow_id BEGIN INSERT INTO starts VALUES (NEW.id); END`
        yield* sql`UPDATE threads SET agent_id='bad_peer' WHERE id=${child}`
        try {
          expect(
            (yield* invoke(id, "subagent_message", { agent: "asker", reference: child, content: "try" })).status,
          ).toBe("success")
        } finally {
          release.release()
        }
        if (running) yield* Fiber.join(running)
        yield* settled(child)
        for (let n = 0; n < 10; n++) yield* TestClock.adjust("250 millis")
        expect((yield* row(child))?.start_failed_at).toEqual(expect.any(Number))
        expect(yield* sql`SELECT id FROM starts WHERE id=${child}`).toHaveLength(1)
        yield* settled(id)
        expect((yield* storedMessages(id)).messages.filter((m) => m.subagent_id === child)).toMatchObject([
          { content: expect.stringContaining("failed to start:") },
        ])
      }).pipe(Effect.provide(makeLayer({ ...env.setup, agents: [...(env.setup.agents ?? []), broken] })))
    },
  )
}

it.effect(
  "decision 7 direct setup failure reports a failed start while dispatched failure and a missing peer do not",
  () => {
    let setupChild = "",
      dispatchChild = "",
      initialized = ""
    const failure = new SqlError({
      reason: new UnknownError({ cause: new Error("read failed"), message: "read failed" }),
    })
    const wrappers = Layer.mergeAll(
      Layer.effect(
        RunStore,
        RunStore.use((store) =>
          Effect.succeed({
            ...store,
            markInitialized: (...args: Parameters<typeof store.markInitialized>) =>
              store.markInitialized(...args).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    initialized = args[0]
                  }),
                ),
              ),
          }),
        ),
      ),
      Layer.effect(
        ThreadStore,
        ThreadStore.use((store) =>
          Effect.succeed({
            ...store,
            listEnv: (...args: Parameters<typeof store.listEnv>) => {
              if (args[0] !== setupChild || initialized !== setupChild) return store.listEnv(...args)
              initialized = ""
              return Effect.fail(failure)
            },
          }),
        ),
      ),
      Layer.effect(
        SubagentStore,
        SubagentStore.use((store) =>
          Effect.succeed({
            ...store,
            list: (id: string) => (id === dispatchChild ? Effect.fail(failure) : store.list(id)),
          }),
        ),
      ),
    )
    const env = upwardSetup([], {
      child: { sideA: { prompt: "worker", subagents: [{ agent: "asker" }] }, sideB: { prompt: "removed" } },
      layer: { stores: Layer.provideMerge(wrappers, inMemory) },
    })
    return Effect.gen(function* () {
      const parent = yield* env.park
      setupChild = yield* childOf(parent.id)
      dispatchChild = yield* childOf(parent.id)
      const good = yield* childOf(parent.id)
      expect(yield* invoke(good, "noop")).toMatchObject({ status: "success", result: "ran" })
      for (const [child, name] of [
        [setupChild, "noop"],
        [dispatchChild, "subagents"],
      ] as const) {
        const state = yield* stateAtRest(child)
        const outcome = yield* Effect.promise(() =>
          state.invokeTool(name, {}).then(
            () => null,
            (e: unknown) => e,
          ),
        )
        expect(outcome).toMatchObject({ _tag: "SetupError" })
        expect(
          yield* row(child),
          child === setupChild ? "direct setup failed" : "dispatched subagents failed",
        ).toMatchObject({
          run_state: "failed",
          run_reason: "fatal_error",
          start_failed_at: child === setupChild ? expect.any(Number) : null,
        })
      }
      yield* verifyDelivery(parent, [delivery(setupChild, expect.stringContaining("failed to start:"))])
    }).pipe(Effect.provide(env.layer))
  },
)
it.effect("decision 5 awaitQuiet stays behind orphan settlement and takeover and status alone starts no parent", () => {
  let watched = "",
    waiting = false
  const release = gate(),
    answering = gate(),
    finish = gate(),
    lead = new ScriptedProvider([
      async () => {
        answering.release()
        await finish.opened
        return { text: "orphan received" }
      },
    ])
  const wrapper = Layer.effect(
    RunStore,
    RunStore.use((store) =>
      Effect.succeed({
        ...store,
        claimStart: (...args: Parameters<typeof store.claimStart>) =>
          Effect.gen(function* () {
            if (args[0] === watched) {
              waiting = true
              yield* Effect.promise(() => release.opened)
            }
            return yield* store.claimStart(...args)
          }),
      }),
    ),
  )
  const env = upwardSetup([], { setup: { provider: lead }, layer: { stores: Layer.provideMerge(wrapper, inMemory) } })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant"),
      child = yield* childOf(id),
      sup = yield* ThreadSupervisor
    sup.control(child)
    const sql = yield* SqlClient
    yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child}`
    yield* orphan(child, sup.holderId, "orphan")
    watched = id
    yield* TestClock.adjust("250 millis")
    try {
      expect(yield* row(child)).toMatchObject({ run_reason: "execution_lost" })
      expect(waiting, "poll reached the parent's takeover claim").toBe(true)
      const quiet = yield* Effect.forkScoped(sup.awaitQuiet(child))
      yield* TestClock.adjust("1 millis")
      expect(quiet.pollUnsafe(), "quiet escaped between settlement and takeover").toBeUndefined()
      release.release()
      yield* Effect.promise(() => answering.opened)
      yield* TestClock.adjust("250 millis")
      expect(quiet.pollUnsafe(), "quiet escaped during the parent's turn").toBeUndefined()
      finish.release()
      yield* Fiber.join(quiet)
    } finally {
      release.release()
      finish.release()
    }
    expect((yield* storedMessages(id)).messages.at(-1)?.content).toBe("orphan received")
    const other = yield* childOf(id)
    yield* orphan(other, "dead", "read-only")
    expect(yield* sup.status(other)).toMatchObject({ reason: "execution_lost" })
    expect((yield* row(id))?.run_state).toBe("idle")
    expect(lead.requests).toHaveLength(1)
  }).pipe(Effect.provide(env.layer))
})
it.effect(
  "decisions 5 and 6 awaitQuiet includes a closed run still joining provider metadata and its parent's resulting turn",
  () => {
    const meta = gate(),
      leave = gate(),
      model = gate(),
      answer = gate()
    const worker = new ScriptedProvider(
      [
        async () => {
          model.release()
          await answer.opened
          return { text: "last reply" }
        },
      ],
      {
        getResponseMetadata: async () => {
          meta.release()
          await leave.opened
          return {}
        },
      },
    )
    const env = upwardSetup([], {
      childProvider: worker,
      child: { maxSessionTurns: 1 },
      setup: { provider: new ScriptedProvider([{ text: "parent finished" }]) },
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant"),
        child = yield* childOf(id),
        sup = yield* ThreadSupervisor
      const send = yield* Effect.forkScoped(sendMessage(child, "close"))
      yield* Effect.promise(() => model.opened)
      const quiet = yield* Effect.forkScoped(sup.awaitQuiet(child))
      yield* Effect.yieldNow
      answer.release()
      yield* Effect.promise(() => meta.opened)
      try {
        yield* TestClock.adjust("250 millis")
        expect(yield* row(child)).toMatchObject({ run_state: "idle", run_reason: "max_session_turns" })
        // A new waiter enters through the local-run check after release cleared the database claim.
        const late = yield* Effect.forkScoped(sup.awaitQuiet(child))
        yield* TestClock.adjust("1 millis")
        expect(late.pollUnsafe()).toBeUndefined()
        expect(quiet.pollUnsafe()).toBeUndefined()
        leave.release()
        yield* Fiber.join(late)
        yield* Fiber.join(quiet)
        expect((yield* storedMessages(id)).messages.at(-1)?.content).toBe("parent finished")
      } finally {
        leave.release()
      }
      yield* Fiber.join(send)
    }).pipe(Effect.provide(env.layer))
  },
)

for (const winner of ["live", "recovery"]) {
  it.effect(`rule 39 settlement racing forced recovery on two connections delivers exactly one ${winner} result`, () =>
    withDatabaseFile((file) => {
      const gateLive = gate(),
        gateRecovery = gate(),
        arrived = gate()
      let child = ""
      const env = upwardSetup([calls("finish", { result: "won" })], {
        layer: {
          stores: Layer.provideMerge(
            holdClose(() => child, arrived, gateLive),
            storeAt(file),
          ),
        },
      })
      return Effect.gen(function* () {
        const parent = yield* env.park
        child = yield* childOf(parent.id)
        const live = yield* Effect.forkScoped(sendMessage(child, "finish"))
        yield* Effect.promise(() => arrived.opened)
        const peer = yield* Effect.forkScoped(
          Effect.andThen(
            Effect.promise(() => gateRecovery.opened),
            RunStore.use((s) => s.recoverThread(child, true)),
          ).pipe(Effect.provide(storeAt(file))),
        )
        try {
          if (winner === "live") {
            gateLive.release()
            yield* Fiber.await(live)
          } else {
            gateRecovery.release()
            yield* Fiber.join(peer)
          }
        } finally {
          gateLive.release()
          gateRecovery.release()
        }
        yield* Fiber.await(live)
        yield* Fiber.await(peer)
        const isLive = winner === "live"
        expect((yield* row(child))?.run_reason).toBe(isLive ? "session_stop" : "execution_lost")
        yield* verifyDelivery(parent, [delivery(child, isLive ? resultText(child, "won") : lostText(child))])
      }).pipe(Effect.provide(env.layer))
    }),
  )
}

it.live(
  "rule 39 SIGKILL inside settlement rolls back the result and status writes one lost-child entry",
  () =>
    Effect.gen(function* () {
      const { db, gate: dir } = yield* setupWithPrefix("spindle-close-cut-"),
        defs = fixture("subagents")
      const flags = ["--dir", defs, "--db", db, "--script", `${defs}/scripts/09-takeover.json`]
      const seed = yield* spindle(dir, ["run", "lead", "-m", "seed", ...flags])
      expect(yield* seed.exit, seed.err.join("\n")).toBe(0)
      const id = yield* threadIn(seed)
      const file = new URL("../../scripts/store-probe.ts", import.meta.url).pathname
      const holder = yield* spawn(dir, file, ["close-hold", "--db", db, "--thread", id, "--cut", "in-settlement"])
      const exit = yield* Effect.forkScoped(holder.exit)
      yield* until(
        "probe to reach its cut or exit",
        Effect.sync(() => holder.out.includes("held in-settlement") || !!exit.pollUnsafe()),
      )
      expect(holder.out, holder.err.join("\n")).toContain("held in-settlement")
      const [child] = yield* query(db, "SELECT id FROM threads WHERE parent_id=? AND run_state='running'", [id])
      expect.assert(child)
      expect(child.id).toEqual(expect.any(String))
      yield* holder.signal("SIGKILL")
      yield* Fiber.join(exit)
      const status = yield* spindle(dir, ["status", String(child.id), "--db", db])
      expect(yield* status.exit, status.err.join("\n")).toBe(0)
      const entries = yield* query(
        db,
        "SELECT seq,wake,json_extract(payload,'$.content') AS content FROM queue WHERE thread_id=? AND json_extract(payload,'$.subagent_id')=?",
        [id, child.id],
      )
      expect(entries).toMatchObject([{ wake: 1, content: lostText(String(child.id)) }])
      expect(yield* query(db, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
      const drain = yield* spindle(dir, ["send", id, "-m", "tick", ...flags])
      expect(yield* drain.exit, drain.err.join("\n")).toBe(0)
      expect(
        yield* query(db, "SELECT admission_seq FROM messages WHERE thread_id=? AND subagent_id=?", [id, child.id]),
      ).toEqual([{ admission_seq: entries[0]?.seq }])
    }).pipe(Effect.timeout("30 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  35000,
)

it.live(
  "decision 5 a child send with held provider metadata exits after printing the parent reply",
  () =>
    Effect.gen(function* () {
      const { db, gate: dir, at } = yield* setupWithPrefix("spindle-cli-metadata-")
      const [parent, child] = yield* Effect.gen(function* () {
        const { id } = yield* ThreadStore.use((s) => s.createThread({ agentId: "drafter" }))
        const child = yield* childOf(id)
        const sql = yield* SqlClient
        yield* sql`UPDATE threads SET agent_id='drafter' WHERE id=${child}`
        return [id, child] as const
      }).pipe(Effect.provide(storeAt(db)))
      yield* touch(at("hold-metadata"))
      const send = yield* spindle(dir, ["send", child, "-m", "draft", "--dir", fixture("subagents"), "--db", db])
      const exit = yield* Effect.forkScoped(send.exit)
      try {
        yield* until(
          "child metadata and durable limit close",
          Effect.gen(function* () {
            if (!(yield* exists(at("metadata-entered")))) return false
            return (
              (yield* query(db, "SELECT run_reason FROM threads WHERE id=?", [child]))[0]?.run_reason ===
              "max_session_turns"
            )
          }),
        )
        expect(exit.pollUnsafe()).toBeUndefined()
      } finally {
        yield* touch(at("release-metadata"))
      }
      expect(yield* Fiber.join(exit), send.err.join("\n")).toBe(0)
      const reply = `ack: ${limitText(child, "ack: draft")}`
      expect(send.out.join("\n")).toContain(reply)
      expect(yield* query(db, "SELECT run_state FROM threads WHERE id=?", [parent])).toEqual([{ run_state: "idle" }])
      expect(yield* query(db, "SELECT content FROM messages WHERE thread_id=? AND role='assistant'", [parent])).toEqual(
        [{ content: reply }],
      )
    }).pipe(Effect.timeout("30 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  35000,
)
it.effect("review finding 6 a turn limit never quotes text that side B injected as side A's reply", () => {
  const transcribe = fnTool(async (s) => {
    await s.injectMessage({ role: "assistant", content: "Transcript entered by side B" })
  })
  const env = upwardSetup([calls("transcribe")], {
    child: { maxSessionTurns: 1, sideA: { human: true }, sideB: { prompt: "worker", stopTool: "transcribe" } },
    tools: { transcribe },
  })
  return Effect.gen(function* () {
    const parent = yield* env.park,
      child = yield* childOf(parent.id)
    const { outcome } = yield* sendMessage(child, "Human request")
    expect(outcome?.reason).toBe("max_session_turns")
    yield* verifyDelivery(parent, [delivery(child, limitText(child))])
  }).pipe(Effect.provide(env.layer))
})
it.effect("review finding 5 a second run on the child does not hide its predecessor's unpublished settlement", () => {
  const held = gate(),
    release = gate()
  let reports = 0
  const worker = new ScriptedProvider([calls("finish", { result: "first" }), { text: "second paused" }], {
    getResponseMetadata: async () => {
      if (++reports === 1) {
        held.release()
        await release.opened
      }
      return {}
    },
  })
  const env = upwardSetup([], {
    childProvider: worker,
    setup: { provider: new ScriptedProvider([{ text: "Parent heard" }]) },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant"),
      child = yield* childOf(id),
      supervisor = yield* ThreadSupervisor
    const first = yield* Effect.forkScoped(sendMessage(child, "finish"))
    try {
      yield* Effect.promise(() => held.opened)
      // The first run's close committed its delivery and still owes the parent its wake.
      expect(yield* pending(id)).toHaveLength(1)
      expect((yield* sendMessage(child, "continue")).outcome?.reason).toBe("stop_on_response")
      const quiet = yield* Effect.forkScoped(supervisor.awaitQuiet(child))
      yield* TestClock.adjust("1 millis")
      expect(quiet.pollUnsafe()).toBeUndefined()
      release.release()
      yield* Fiber.join(quiet)
      expect(yield* pending(id)).toEqual([])
      expect((yield* storedMessages(id)).messages.at(-1)?.content).toBe("Parent heard")
    } finally {
      release.release()
    }
    yield* Fiber.join(first)
  }).pipe(Effect.provide(env.layer))
})
it.effect("review finding 3 a send that recovers a lost child wakes the parent before the quiet wait ends", () => {
  const env = upwardSetup([{ text: "child paused" }], {
    setup: { provider: new ScriptedProvider([{ text: "parent read the loss" }]) },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant"),
      child = yield* childOf(id),
      sql = yield* SqlClient,
      supervisor = yield* ThreadSupervisor
    yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child}`
    // The child's last run took an entry, and its holder is gone.
    yield* orphan(child, "dead", "lost")
    expect((yield* sendMessage(child, "resume")).outcome?.reason).toBe("stop_on_response")
    yield* supervisor.awaitQuiet(child)
    expect(yield* pending(id)).toEqual([])
    expect((yield* storedMessages(id)).messages.filter((m) => m.subagent_id === child)).toMatchObject([
      { content: lostText(child) },
    ])
  }).pipe(Effect.provide(env.layer))
})
it.effect(
  "infrastructure:runtime:7e19608c a created child keeps its relationship's mode, and only an implicit close wakes the parent",
  () => {
    const env = upwardSetup([calls("finish", { result: "quiet" }), calls("finish", { result: "loud" })], {
      setup: {
        provider: new ScriptedProvider([{ text: "parent read the result" }]),
        side: {
          stopOnResponse: true,
          subagents: [{ agent: "asker" }, { agent: "asker", as: "quiet", parentCommunication: "explicit" }],
        },
      },
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant"),
        sql = yield* SqlClient
      yield* sql`CREATE TEMP TABLE parent_claims(id TEXT)`
      yield* sql`CREATE TEMP TRIGGER count_claims AFTER UPDATE OF flow_id ON threads WHEN OLD.flow_id IS NULL AND NEW.flow_id IS NOT NULL BEGIN INSERT INTO parent_claims VALUES (NEW.id); END`
      const claims = Effect.map(sql`SELECT id FROM parent_claims WHERE id=${id}`, (rows) => rows.length)
      const create = (relationship: string) =>
        Effect.gen(function* () {
          const created = yield* invoke(id, "subagent_create", { agent: relationship, name: relationship })
          expect.assert(created.status === "success" && created.result)
          const child: string = JSON.parse(created.result).reference
          yield* settled(child)
          yield* settled(id)
          return child
        })
      const quiet = yield* create("quiet")
      expect(yield* sql`SELECT parent_communication FROM subagents WHERE reference=${quiet}`).toEqual([
        { parent_communication: "explicit" },
      ])
      expect(yield* row(quiet)).toMatchObject({ run_reason: "session_stop", session_id: null })
      // The create's own direct call is the parent's only claim, and nothing waits on its queue.
      expect(yield* claims).toBe(1)
      expect(yield* pending(id)).toEqual([])
      const loud = yield* create("asker")
      expect(yield* sql`SELECT parent_communication FROM subagents WHERE reference=${loud}`).toEqual([
        { parent_communication: "implicit" },
      ])
      // The second create's direct call, then the claim that the close's delivery woke.
      expect(yield* claims).toBe(3)
      expect(yield* pending(id)).toEqual([])
      expect((yield* storedMessages(id)).messages.filter((m) => m.subagent_id)).toMatchObject([
        { subagent_id: loud, content: resultText(loud, "loud") },
      ])
    }).pipe(Effect.provide(env.layer))
  },
)
it.effect("fix round 2 item 2 a send after an earlier stopAll still wakes the parent its recovery delivered to", () => {
  const active = gate(),
    release = gate()
  const env = upwardSetup([{ text: "child paused" }], {
    setup: {
      provider: new ScriptedProvider([
        async () => {
          active.release()
          await release.opened
          return { text: "stopping earlier send" }
        },
        { text: "parent read the loss" },
      ]),
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant"),
      child = yield* childOf(id),
      sql = yield* SqlClient,
      supervisor = yield* ThreadSupervisor
    yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child}`
    yield* orphan(child, "dead", "lost")
    // An earlier command's Ctrl-C stops new starts until a human sends again.
    const earlier = yield* Effect.forkScoped(sendMessage(id, "first command"))
    yield* Effect.promise(() => active.opened)
    try {
      expect(yield* supervisor.stopAll).toBe(true)
    } finally {
      release.release()
    }
    yield* Fiber.join(earlier)
    expect((yield* sendMessage(child, "resume")).outcome?.reason).toBe("stop_on_response")
    yield* supervisor.awaitQuiet(child)
    expect(yield* pending(id)).toEqual([])
    expect((yield* storedMessages(id)).messages.filter((m) => m.subagent_id === child)).toMatchObject([
      { content: lostText(child) },
    ])
  }).pipe(Effect.provide(env.layer))
})
it.effect("fix round 2 item 4 a turn limit omits side A's reply once side B edited it in place", () => {
  const editor = defineHandler({
    execute: async (state, message) => {
      await state.updateMessage(message.id, { content: "Revision written by B" })
    },
  })
  const env = upwardSetup([{ text: "Draft written by A" }], {
    child: { maxSessionTurns: 2, sideA: { prompt: "worker", stopOnResponse: true }, sideB: { handler: "editor" } },
    handlers: { editor },
  })
  return Effect.gen(function* () {
    const parent = yield* env.park,
      child = yield* childOf(parent.id)
    expect((yield* sendMessage(child, "start")).outcome?.reason).toBe("max_session_turns")
    expect((yield* storedMessages(child)).messages.find((m) => m.role === "assistant")?.content).toBe(
      "Revision written by B",
    )
    yield* verifyDelivery(parent, [delivery(child, limitText(child))])
  }).pipe(Effect.provide(env.layer))
})
