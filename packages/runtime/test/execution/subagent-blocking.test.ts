import { expect, it } from "@effect/vitest"
import { defineHandler, defineHook, definePrompt } from "@standardagents/spec"
import type { SubagentRelationship, ThreadState } from "@standardagents/spec"
import { Duration, Effect, Fiber, FileSystem, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { ScriptStep } from "#conformance/ScriptedProvider.ts"
import { PlatformLive, processId } from "#platform"
import { HookTimeout } from "#runtime/execution/hooks.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { classify } from "#runtime/store/classified.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external, ValueNotJson } from "#runtime/store/model.ts"
import type { Claim } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { fixture } from "#runtime/test/cli/chat-process.ts"
import { setupWithPrefix, spindle } from "#runtime/test/cli/processes.ts"
import { createCall, results, row, seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, fnTool, limitText, pending, resultText, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const relationship: SubagentRelationship = {
  agent: "asker",
  blocking: true,
  maxInstances: 1,
  initUserMessageProperty: "topic",
  parentCommunication: "explicit",
}
const create = (topic = "request") => createCall("asker", topic, { topic })
const secrets = { values: new Set<string>(), names: new Set<string>() }
const childRefs = (parent: string) =>
  SqlClient.use((sql) => sql<{ id: string }>`SELECT id FROM threads WHERE parent_id=${parent} ORDER BY rowid`)
const waits = (child: string) =>
  SqlClient.use(
    (sql) =>
      sql<{
        wait_id: string
        entry_seq: number
        session_id: string | null
        outcome: string | null
        result: string | null
      }>`SELECT wait_id,entry_seq,session_id,outcome,result FROM subagent_waits WHERE child=${child} ORDER BY entry_seq`,
  )

// The store tests take the child's entries themselves. A fresh human send can still claim its parent normally.
const manualStarts = Layer.effect(
  RunStore,
  RunStore.use((store) =>
    Effect.succeed({
      ...store,
      claimStart: (id: string, c: Claim) => (c.stop ? Effect.succeed(false) : store.claimStart(id, c)),
    }),
  ),
).pipe(Layer.provideMerge(inMemory))

const parentSteps = [{ toolCalls: [create()] }, { text: "parent settled" }]
const setup = (steps: readonly ScriptStep[] = [], options: Parameters<typeof upwardSetup>[1] = {}, manual = false) => {
  const env = upwardSetup(steps, {
    ...options,
    setup: {
      side: { subagents: [relationship], stopOnResponse: true },
      provider: new ScriptedProvider(parentSteps),
      ...options.setup,
    },
  })
  return makeLayer(env.setup, { ...(manual ? { stores: manualStarts } : {}), ...options.layer })
}

const start = Effect.gen(function* () {
  const { id } = yield* createThread("assistant")
  const run = yield* Effect.forkScoped(sendMessage(id, "go"))
  return { id, run }
})

// Race a durable predicate with completion. An early refusal reaches the assertion immediately.
const during = <A, E, R>(fiber: Fiber.Fiber<A, E>, predicate: Effect.Effect<boolean, unknown, R>) =>
  Effect.gen(function* () {
    while (!(yield* predicate) && !fiber.pollUnsafe()) {
      yield* Effect.yieldNow
    }
  })
const pendingCount = <A, E>(run: Fiber.Fiber<A, E>, child: string, count: number) =>
  during(
    run,
    Effect.map(pending(child), (entries) => entries.length === count),
  )
const admitted = Effect.gen(function* () {
  const { id, run } = yield* start
  yield* during(
    run,
    Effect.map(childRefs(id), (rows) => rows.length > 0),
  )
  const [child] = yield* childRefs(id)
  expect.assert(child, (yield* results(id))[0]?.content ?? "The handler returned without a child")
  return { id, run, child: child.id }
})
const claim = (flowId: string) =>
  Effect.gen(function* () {
    const holder = crypto.randomUUID()
    yield* RunStore.use((s) => s.acquireHolder({ id: holder, pid: processId }))
    return { holder, flowId }
  })
const take = (id: string, claim: Claim) =>
  Effect.gen(function* () {
    const runs = yield* RunStore
    yield* runs.markInitialized(id, { kind: "flow", flowId: claim.flowId })
    const next = yield* runs.nextQueued(id, claim)
    expect.assert(next?.kind === "message")
    yield* MessageStore.use((s) =>
      s.insertMessage(
        id,
        { role: next.message.role, content: next.message.content, id: crypto.randomUUID(), created_at: 1 },
        { kind: "flow", flowId: claim.flowId },
        { dequeue: next.seq, deliveredTo: "a" },
      ),
    )
    return next.seq
  })
const close = (id: string, claim: Claim, result: string) =>
  RunStore.use((s) =>
    s.settle(
      id,
      claim,
      { state: "idle", reason: "session_stop" },
      { continueIfQueued: false, closing: "", upward: { result, secrets } },
    ),
  )
const park = (child: string, c: Claim, reason: "stop_on_response" | "handler_idle") =>
  RunStore.use((runs) =>
    runs.settle(child, c, { state: "idle", reason }, { continueIfQueued: false, closing: "", due: "b" }),
  )
const begin = (child: string) =>
  Effect.gen(function* () {
    const c = yield* claim(crypto.randomUUID())
    expect(yield* RunStore.use((s) => s.claimStart(child, c))).toBeTruthy()
    return c
  })
const advance = TestClock.adjust("250 millis")

for (const mode of ["implicit", "explicit"] as const) {
  it.effect(`blocking stopSession returns its payload and writes the ${mode} notification policy`, () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* sendMessage(id, "go")
      expect(yield* results(id)).toMatchObject([{ name: "subagent_create", tool_status: "success", content: "signed" }])
      const [child] = yield* childRefs(id)
      expect.assert(child)
      const messages = (yield* storedMessages(id)).messages.filter((m) => m.subagent_id === child.id)
      expect(messages).toMatchObject(
        mode === "implicit" ? [{ content: resultText(child.id, "signed"), silent: true }] : [],
      )
      expect(yield* waits(child.id)).toStrictEqual([])
    }).pipe(
      Effect.provide(
        setup([calls("signal", { stop: { result: "signed" } })], {
          setup: { side: { subagents: [{ agent: "asker", blocking: true, parentCommunication: mode }] } },
        }),
      ),
    ),
  )
}

it.effect("a limit returns the full limit diagnostic with the closing prompt's last reply", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* sendMessage(id, "go")
    const [child] = yield* childRefs(id)
    expect((yield* results(id))[0]).toMatchObject({
      tool_status: "error",
      content: limitText(child?.id ?? "missing", "draft"),
    })
  }).pipe(Effect.provide(setup([{ text: "draft" }], { child: { maxSessionTurns: 1 } }))),
)

it.effect("a stopped child with an open session and no live subtree ends with the reachable-child error", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* sendMessage(id, "go", { stepCap: 1 })
    const [answer] = yield* results(id)
    expect(answer).toMatchObject({ tool_status: "error", content: expect.stringMatching(/subagent_message/u) })
    expect(answer?.content).toMatch(/idle|max_total_steps|stalled/iu)
    const [child] = yield* childRefs(id)
    expect.assert(child)
    expect(yield* row(child.id)).toMatchObject({ run_reason: "max_total_steps", session_id: expect.any(String) })
  }).pipe(Effect.provide(setup([calls("noop")]))),
)

it.effect("a failed start answers all pending entries before a retry clears start_failed_at", () =>
  Effect.gen(function* () {
    const { id, child, run } = yield* admitted
    const runs = yield* RunStore
    const c = yield* begin(child)
    const rest = yield* stateAtRest(child)
    yield* Effect.promise(() => rest.setEnv("CHILD_SECRET", "closing-private-word", { type: "secret" }))
    yield* runs.settle(
      child,
      c,
      { state: "failed", reason: "fatal_error" },
      {
        continueIfQueued: false,
        closing: "",
        startFailed: true,
        upward: { error: "cannot initialize closing-private-word", secrets },
      },
    )
    const [answered] = yield* waits(child)
    expect(answered).toMatchObject({
      session_id: null,
      outcome: "start_failed",
      result: expect.stringContaining("cannot initialize [redacted]"),
    })
    yield* runs.admit(
      child,
      { kind: "message", message: { role: "user", content: "retry" } },
      undefined,
      external,
      false,
      [],
      true,
    )
    const retry = yield* begin(child)
    yield* take(child, retry)
    yield* close(child, retry, "new answer")
    yield* advance
    yield* Fiber.join(run)
    expect((yield* results(id))[0]).toMatchObject({
      tool_status: "error",
      content: expect.stringContaining("cannot initialize [redacted]"),
    })
  }).pipe(Effect.provide(setup([], {}, true))),
)

it.effect("quarantine and discard before observation still end the exact wait as failed delivery", () =>
  Effect.gen(function* () {
    const { id, child, run } = yield* admitted
    const c = yield* begin(child)
    const sql = yield* SqlClient
    const runs = yield* RunStore
    const [q] = yield* pending(child)
    expect.assert(q)
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE queue SET payload='{}' WHERE seq=${q.seq}`
        expect(yield* runs.nextQueued(child, c)).toBeUndefined()
        expect(yield* runs.discardFailed(child, String(q.seq))).toBe("message")
      }),
    )
    yield* advance
    yield* Fiber.join(run)
    const [answer] = yield* results(id)
    expect(answer).toMatchObject({ tool_status: "error" })
    expect(answer?.content).toMatch(/failed.delivery|delivery.*failed|failed to deliver/iu)
    expect(answer?.content).toContain("subagent_message")
    expect(yield* waits(child)).toStrictEqual([])
  }).pipe(Effect.provide(setup([], {}, true))),
)

for (const end of [
  "empty answer then terminate",
  "terminate without answer",
  "forced loss",
  "dead holder",
  "orphan poll",
] as const) {
  it.effect(`bound wait returns the durable outcome for ${end}`, () =>
    Effect.gen(function* () {
      const { id, child, run } = yield* admitted
      const c = yield* begin(child)
      const runs = yield* RunStore
      const sql = yield* SqlClient
      yield* take(child, c)
      const session = (yield* row(child))?.session_id
      expect(yield* waits(child)).toMatchObject([{ session_id: session, outcome: null }])
      if (end.includes("terminate")) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            if (end === "empty answer then terminate") {
              yield* close(child, c, "")
            }
            yield* runs.terminate(child, external)
          }),
        )
      } else if (end === "orphan poll") {
        const local = (yield* ThreadSupervisor).holderId
        yield* sql`UPDATE threads SET holder_id=${local} WHERE id=${child}`
      } else if (end === "dead holder") {
        yield* sql`INSERT INTO holders(id,pid) VALUES('departed',-1)`
        yield* sql`UPDATE threads SET holder_id='departed' WHERE id=${child}`
        yield* runs.recoverLost()
      } else {
        yield* runs.recoverThread(child, true)
      }
      yield* advance
      yield* Fiber.join(run)
      const [answer] = yield* results(id)
      if (end === "empty answer then terminate") {
        expect(answer).toMatchObject({ tool_status: "success", content: "" })
      } else {
        expect(answer?.tool_status).toBe("error")
        if (end === "terminate without answer") {
          expect(answer?.content).toMatch(/terminated/iu)
          expect(answer?.content).not.toContain("subagent_message")
        } else {
          expect(answer?.content).toContain(
            "Spindle lost the child's run before it settled, so it does not know the outcome.",
          )
        }
      }
      expect(yield* waits(child)).toStrictEqual([])
    }).pipe(Effect.provide(setup([], {}, true))),
  )
}

it.effect(
  "a bound wait outlives the tool timeout, a graceful stop and a fatal unrelated direct run on its parked child",
  () =>
    Effect.gen(function* () {
      const { id, child, run } = yield* admitted
      const c = yield* begin(child)
      const runs = yield* RunStore
      const supervisor = yield* ThreadSupervisor
      yield* take(child, c)
      yield* park(child, c, "stop_on_response")
      const session = (yield* row(child))?.session_id
      const direct = yield* claim("unrelated")
      yield* runs.claimDirect(child, direct, external)
      yield* runs.settle(
        child,
        direct,
        { state: "failed", reason: "fatal_error" },
        { continueIfQueued: false, closing: "", direct: { watermark: 0, wakeSenders: false } },
      )
      expect((yield* registryFromStore(id, child))?.status).toBe("awaiting_human")
      expect(yield* supervisor.stop(id)).toBe(true)
      yield* TestClock.adjust("2 seconds")
      expect(run.pollUnsafe()).toBeUndefined()
      expect(yield* waits(child)).toMatchObject([{ session_id: session, outcome: null }])
      const finishing = yield* claim("finishing")
      yield* runs.claimDirect(child, finishing, external)
      yield* close(child, finishing, "approved")
      yield* advance
      yield* Fiber.join(run)
      expect((yield* results(id))[0]).toMatchObject({ tool_status: "success", content: "approved" })
    }).pipe(
      Effect.provide(
        setup(
          [],
          { layer: { toolTimeout: (name) => (name === "subagent_create" ? Duration.millis(20) : undefined) } },
          true,
        ),
      ),
    ),
)

const registryFromStore = (id: string, child: string) =>
  Effect.map(stateAtRest(id), (s) => s.children.find((c) => c.reference === child))

for (const source of ["running", "start obligation", "awaiting human"] as const) {
  it.effect(`only a grandchild ${source} keeps the bound call pending until the subtree stalls`, () =>
    Effect.gen(function* () {
      const { id, child, run } = yield* admitted
      const c = yield* begin(child)
      const runs = yield* RunStore
      const sql = yield* SqlClient
      yield* take(child, c)
      const grand = (yield* seedChild(child)).id
      yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${grand}`
      const gc = yield* claim("grandchild")
      if (source === "running") {
        yield* runs.claimDirect(grand, gc, external)
      } else if (source === "awaiting human") {
        yield* sql`UPDATE threads SET session_id='open-human',session_due='b',initialized_at=1 WHERE id=${grand}`
      } else {
        yield* runs.admit(
          grand,
          { kind: "message", message: { role: "user", content: "work" } },
          undefined,
          external,
          false,
          [],
          true,
        )
      }
      yield* runs.settle(
        child,
        c,
        { state: "idle", reason: "max_total_steps" },
        { continueIfQueued: false, closing: "" },
      )
      yield* advance
      expect(run.pollUnsafe()).toBeUndefined()
      expect(yield* waits(child)).toMatchObject([{ session_id: expect.any(String), outcome: null }])
      yield* runs.terminate(grand, external)
      yield* advance
      yield* Fiber.join(run)
      expect((yield* results(id))[0]).toMatchObject({
        tool_status: "error",
        content: expect.stringContaining("subagent_message"),
      })
    }).pipe(Effect.provide(setup([], {}, true))),
  )
}

const concurrent = (handler: (s: ThreadState) => Promise<void>, created: string[] = []) =>
  setup(
    [],
    {
      setup: {
        agent: {
          sideA: { handler: "delegate", subagents: [relationship] },
          sideB: { human: true },
          hooks: ["created"],
        },
        prompts: [
          definePrompt({
            name: "worker",
            model: "worker",
            toolDescription: "worker",
            prompt: "Review.",
            requiredSchema: z.object({ topic: z.string() }),
          }),
        ],
      },
      handlers: { delegate: defineHandler({ execute: async (s) => handler(s) }) },
      hooks: [
        defineHook({
          id: "created",
          hook: "after_subagent_created",
          execute: async (_s, c) => {
            created.push(c.threadId)
          },
        }),
      ],
    },
    true,
  )

const concurrentAdmissions = (id: string) =>
  Effect.gen(function* () {
    const refs = yield* childRefs(id)
    expect(refs).toHaveLength(1)
    const child = refs[0]?.id
    expect.assert(child)
    const entries = yield* pending(child)
    const before = yield* waits(child)
    expect(before.map((w) => w.entry_seq)).toStrictEqual(entries.map((q) => q.seq))
    expect(new Set(before.map((w) => w.wait_id)).size).toBe(2)
    expect(entries).toMatchObject(
      [0, 1].map(() => ({ wake: 1, payload: { role: "user", metadata: { forwarded_from: id } } })),
    )
    const topics = entries.map((q) => q.payload.content)
    expect([...topics].toSorted()).toStrictEqual(["first [redacted]", "second [redacted]"])
    const initial = yield* row(child)
    expect(JSON.parse(String(initial?.creation_arguments))).toStrictEqual({ topic: topics[0] })
    expect(initial?.arguments).toBe(initial?.creation_arguments)
    return { child, entries, topics }
  })

it.effect("two concurrent handler invocations bind separate entries and receive the session that took each one", () => {
  const created: string[] = []
  const observed: unknown[] = []
  let afterReturn: (child: string) => Promise<unknown> = async () => undefined
  const layer = concurrent(async (s) => {
    await s.setEnv("KEY", "fixture-private-token", { type: "secret" })
    await Promise.all(
      ["first", "second"].map(async (topic) => {
        const answer = await s.invokeTool("subagent_create", create(`${topic} fixture-private-token`).arguments)
        observed.push({ topic, answer, waits: s.children[0] ? await afterReturn(s.children[0].reference) : [] })
      }),
    )
  }, created)
  return Effect.gen(function* () {
    const sql = yield* SqlClient
    const runs = yield* RunStore
    const read = Effect.runPromiseWith(yield* Effect.context<never>())
    afterReturn = (child) => read(sql`SELECT result FROM subagent_waits WHERE child=${child} AND outcome IS NOT NULL`)
    const { id, run } = yield* start
    const queued = sql`SELECT seq FROM queue WHERE thread_id IN (SELECT id FROM threads WHERE parent_id=${id})`
    yield* during(
      run,
      Effect.map(queued, (rows) => rows.length === 2),
    )
    const { child, entries, topics } = yield* concurrentAdmissions(id)
    const first = yield* begin(child)
    yield* take(child, first)
    const session = (yield* row(child))?.session_id
    expect(yield* waits(child)).toMatchObject([{ session_id: session }, { session_id: null }])
    yield* park(child, first, "handler_idle")
    const direct = yield* claim("direct-close")
    yield* runs.claimDirect(child, direct, external)
    expect((yield* waits(child))[1]?.session_id).toBeNull()
    yield* close(child, direct, topics[0])
    yield* advance
    yield* during(
      run,
      Effect.sync(() => observed.length > 0),
    )
    expect(observed).toMatchObject([{ answer: { result: topics[0] }, waits: [] }])
    expect(yield* waits(child)).toMatchObject([{ entry_seq: entries[1]?.seq, session_id: null, outcome: null }])
    const second = yield* begin(child)
    yield* take(child, second)
    expect((yield* row(child))?.session_id).not.toBe(session)
    yield* close(child, second, topics[1])
    yield* advance
    yield* Fiber.join(run)
    expect(created).toStrictEqual([child])
    expect(observed).toStrictEqual(
      topics.map((t) => ({
        topic: t.split(" ")[0],
        answer: expect.objectContaining({ status: "success", result: t }),
        waits: [],
      })),
    )
    expect(yield* waits(child)).toStrictEqual([])
  }).pipe(Effect.provide(layer))
})

it.effect(
  "a validated continuation preserves current and creation arguments and rejects invalid input without an admission",
  () => {
    const replies: unknown[] = []
    const created: string[] = []
    const layer = concurrent(async (s) => {
      for (const topic of ["original", 17, "changed"]) {
        replies.push(await s.invokeTool("subagent_create", { agent: "asker", name: "review", arguments: { topic } }))
      }
    }, created)
    return Effect.gen(function* () {
      const { id, run } = yield* admitted
      const [ref] = yield* childRefs(id)
      expect.assert(ref)
      const child = ref.id
      const sql = yield* SqlClient
      const original = yield* begin(child)
      yield* take(child, original)
      yield* sql`UPDATE threads SET arguments='{"topic":"edited"}' WHERE id=${child}`
      yield* close(child, original, "first result")
      yield* advance
      yield* during(
        run,
        Effect.map(pending(child), (p) => p.length > 0),
      )
      expect(replies).toMatchObject([
        { status: "success", result: "first result" },
        { status: "error", error_code: "subagent_arguments_required" },
      ])
      expect(yield* pending(child)).toMatchObject([{ payload: { content: "changed" } }])
      expect(yield* waits(child)).toHaveLength(1)
      const again = yield* begin(child)
      yield* take(child, again)
      yield* close(child, again, "continued")
      yield* advance
      yield* Fiber.join(run)
      expect(replies[2]).toMatchObject({ status: "success", result: "continued" })
      expect(yield* row(child)).toMatchObject({
        creation_arguments: '{"topic":"original"}',
        arguments: '{"topic":"edited"}',
      })
      expect(created).toStrictEqual([child])
    }).pipe(Effect.provide(layer))
  },
)

it.effect("a continuation redacts a value only its target classifies, as subagent_message does (rule C5)", () => {
  const token = "continuation-target-canary"
  const layer = concurrent(async (s) => {
    await s.invokeTool("subagent_create", create("first").arguments)
    await s.invokeTool("subagent_create", create(token).arguments)
  })
  return Effect.gen(function* () {
    const { child, id, run } = yield* admitted
    const c = yield* begin(child)
    yield* take(child, c)
    const target = yield* stateAtRest(child)
    yield* Effect.promise(() => target.setEnv("TARGET_ONLY", token, { type: "secret" }))
    yield* close(child, c, "done")
    yield* advance
    yield* pendingCount(run, child, 1)
    const continued = (yield* pending(child))[0]?.payload.content
    const again = yield* begin(child)
    yield* take(child, again)
    yield* close(child, again, "done again")
    yield* advance
    yield* Fiber.join(run)
    const parent = yield* stateAtRest(id)
    yield* Effect.promise(() =>
      parent.invokeTool("subagent_message", { reference: child, agent: "asker", content: token }),
    )
    const messaged = (yield* pending(child))[0]?.payload.content
    expect(messaged).toBe("[redacted]")
    expect(continued).toBe(messaged)
  }).pipe(Effect.provide(layer))
})

it.effect("a failed start answers both pending handler waits and a later admission cannot revive either", () => {
  const answers: unknown[] = []
  const layer = concurrent(async (s) => {
    answers.push(
      ...(await Promise.all(["one", "two"].map((topic) => s.invokeTool("subagent_create", create(topic).arguments)))),
    )
  })
  return Effect.gen(function* () {
    const { id, child, run } = yield* admitted
    yield* pendingCount(run, child, 2)
    const c = yield* begin(child)
    const runs = yield* RunStore
    const sql = yield* SqlClient
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* runs.settle(
          child,
          c,
          { state: "failed", reason: "fatal_error" },
          { startFailed: true, closing: "", continueIfQueued: false, upward: { secrets, error: "start diagnostic" } },
        )
        expect(yield* waits(child)).toMatchObject(
          [1, 2].map(() => ({
            outcome: "start_failed",
            session_id: null,
            result: expect.stringContaining("start diagnostic"),
          })),
        )
        yield* runs.admit(
          child,
          { kind: "message", message: { role: "user", content: "retry" } },
          undefined,
          external,
          false,
          [],
          true,
        )
        expect((yield* row(child))?.start_failed_at).toBeNull()
      }),
    )
    yield* advance
    yield* Fiber.join(run)
    expect(answers).toMatchObject(
      [1, 2].map(() => ({ status: "error", error: expect.stringContaining("start diagnostic") })),
    )
    expect(yield* results(id)).toStrictEqual([])
    expect(yield* waits(child)).toStrictEqual([])
  }).pipe(Effect.provide(layer))
})

for (const mode of ["implicit", "explicit"] as const) {
  it.effect(`the ${mode} committed answer redacts a newly classified child secret including attachment notes`, () => {
    const layer = setup([], { setup: { side: { subagents: [{ ...relationship, parentCommunication: mode }] } } }, true)
    return Effect.gen(function* () {
      const { child, run, id } = yield* admitted
      const c = yield* begin(child)
      const runs = yield* RunStore
      const sql = yield* SqlClient
      yield* take(child, c)
      const rest = yield* stateAtRest(child)
      yield* Effect.promise(() => rest.setEnv("PRIVATE", "private-at-close", { type: "secret" }))
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* runs.settle(
            child,
            c,
            { state: "idle", reason: "session_stop" },
            {
              continueIfQueued: false,
              closing: "",
              upward: { secrets, result: "hello private-at-close", attachments: ["/private-at-close.txt"] },
            },
          )
          const [answer] = yield* sql`SELECT * FROM subagent_waits WHERE child=${child}`
          expect(answer).toMatchObject({ outcome: "success", result: expect.stringContaining("hello [redacted]") })
          expect(JSON.stringify(answer)).not.toContain("private-at-close")
          const queued = yield* pending(id)
          expect(queued).toHaveLength(mode === "implicit" ? 1 : 0)
          expect(JSON.stringify(queued)).not.toContain("private-at-close")
        }),
      )
      yield* advance
      yield* Fiber.join(run)
      const [answer] = yield* results(id)
      expect(answer?.content).toContain("hello [redacted]")
      expect(answer?.content).toContain("/[redacted].txt")
    }).pipe(Effect.provide(layer))
  })
}

it.effect("handler peer participation at the same numeric sequence does not bind before the actual dequeue", () =>
  Effect.gen(function* () {
    const { id, child, run } = yield* admitted
    const c = yield* begin(child)
    const sql = yield* SqlClient
    const runs = yield* RunStore
    const [entry] = yield* pending(child)
    expect.assert(entry)
    // Message and queue sequences come from independent counters. Seed a peer delivery with a colliding sequence.
    // Move the pending entry and its wait forward together if that sequence already belongs to a parent message.
    const collision = 10_000 + entry.seq
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE queue SET seq=${collision} WHERE seq=${entry.seq}`
        yield* sql`UPDATE subagent_waits SET entry_seq=${collision} WHERE child=${child} AND entry_seq=${entry.seq}`
        yield* sql`INSERT INTO messages(seq,id,thread_id,role,content,created_at) VALUES(${collision},'peer',${child},'assistant','to peer',1)`
      }),
    )
    expect(yield* runs.advanceDelivery(child, c.flowId, "b", collision)).toMatchObject({ id: "peer" })
    expect(yield* waits(child)).toMatchObject([{ entry_seq: collision, session_id: null }])
    yield* close(child, c, "earlier session")
    expect(yield* waits(child)).toMatchObject([{ outcome: null, session_id: null }])
    const next = yield* begin(child)
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* take(child, next)
        const session = (yield* row(child))?.session_id
        expect(session).toStrictEqual(expect.any(String))
        expect(yield* waits(child)).toMatchObject([{ entry_seq: collision, session_id: session }])
      }),
    )
    yield* close(child, next, "taken")
    yield* advance
    yield* Fiber.join(run)
    expect((yield* results(id))[0]?.content).toBe("taken")
  }).pipe(Effect.provide(setup([], {}, true))),
)

const pairedCommit = (child: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    // Either statement may run first. A deferred foreign key disallows committing one without its counterpart.
    yield* sql`CREATE TEMP TABLE result_phase(n INTEGER PRIMARY KEY)`
    yield* sql`CREATE TEMP TABLE wait_phase(n INTEGER REFERENCES result_phase(n) DEFERRABLE INITIALLY DEFERRED)`
    yield* sql`INSERT INTO result_phase VALUES(0)`
    yield* sql`INSERT INTO wait_phase VALUES(0)`
    yield* sql`CREATE TEMP TABLE target_child(id TEXT PRIMARY KEY)`
    yield* sql`INSERT INTO target_child VALUES(${child})`
    yield* sql`CREATE TEMP TRIGGER wait_removed AFTER DELETE ON subagent_waits WHEN OLD.child IN (SELECT id FROM target_child)
    BEGIN UPDATE wait_phase SET n=1; END`
    yield* sql`CREATE TEMP TRIGGER result_inserted AFTER INSERT ON messages WHEN NEW.role='tool' AND NEW.name='subagent_create'
    BEGIN UPDATE result_phase SET n=1; END`
  })
for (const dispatch of ["model", "queued"] as const) {
  it.effect(`a ${dispatch} caller commits the result and its wait acknowledgement together`, () => {
    const park = gate()
    const leave = gate()
    const pause = defineHook({
      id: "pause_result",
      hook: "before_store_tool_result",
      execute: async (_s, c, r) => {
        if (c.function.name === "subagent_create") {
          park.release()
          await leave.opened
        }
        return r
      },
    })
    const provider = new ScriptedProvider(dispatch === "model" ? parentSteps : [{ text: "drained" }])
    const layer = setup([calls("finish", { result: "committed" })], {
      hooks: [pause],
      setup: { agent: { hooks: ["pause_result"] }, provider },
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      if (dispatch === "queued") {
        const root = yield* stateAtRest(id)
        yield* Effect.promise(async () => {
          await root.queueTool("subagent_create", create().arguments)
        })
      }
      const run = yield* Effect.forkScoped(sendMessage(id, "go"))
      yield* Effect.raceFirst(
        Effect.promise(() => park.opened),
        Fiber.join(run),
      )
      const [child] = yield* childRefs(id)
      expect.assert(child, "Expected an answered child awaiting the caller's result insert")
      expect(yield* waits(child.id)).toMatchObject([{ outcome: "success", result: "committed" }])
      expect(yield* results(id)).toStrictEqual([])
      yield* pairedCommit(child.id)
      leave.release()
      yield* Fiber.join(run)
      const [answer] = yield* results(id)
      const sql = yield* SqlClient
      expect(answer).toMatchObject({ tool_status: "success", content: "committed" })
      expect(
        yield* sql`SELECT p.tool_calls FROM messages m JOIN messages p ON m.caller_seq=p.seq WHERE m.thread_id=${id} AND m.role='tool'`,
      ).toMatchObject([{ tool_calls: expect.stringContaining(String(answer?.tool_call_id)) }])
      expect(yield* waits(child.id)).toStrictEqual([])
    }).pipe(Effect.ensuring(Effect.sync(leave.release)), Effect.provide(layer))
  })
}

it.effect("a hook timeout removes only its transient invocation before the surviving handler resumes", () => {
  let delivered = false
  const expired = gate()
  const hook = defineHook({
    id: "inner",
    hook: "before_create_message",
    execute: async (s, m) => {
      if (m.content === "enter hook") {
        await s.invokeTool("subagent_create", create("hook").arguments)
        delivered = true
      }
      return m
    },
  })
  const handler = defineHandler({
    execute: async (s) => {
      const survivor = s.invokeTool("subagent_create", create("handler").arguments)
      await s.injectMessage({ role: "assistant", content: "enter hook" }).catch(() => undefined)
      expired.release()
      await survivor
    },
  })
  const layer = setup(
    [],
    {
      handlers: { delegate: handler },
      hooks: [hook],
      setup: {
        agent: { sideA: { handler: "delegate", subagents: [relationship] }, sideB: { human: true }, hooks: ["inner"] },
      },
    },
    true,
  )
  return Effect.gen(function* () {
    const { child, run } = yield* admitted
    yield* pendingCount(run, child, 2)
    const owner = (yield* pending(child)).find((q) => q.payload.content === "handler")
    expect.assert(owner)
    const survivor = (yield* waits(child)).find((w) => w.entry_seq === owner.seq)?.wait_id
    expect.assert(survivor)
    yield* TestClock.adjust("100 millis")
    yield* Effect.promise(() => expired.opened)
    yield* during(
      run,
      Effect.map(waits(child), (w) => w.length === 1),
    )
    expect(yield* waits(child)).toMatchObject([{ wait_id: survivor }])
    expect(delivered).toBe(false)
    const c = yield* begin(child)
    yield* take(child, c)
    yield* take(child, c)
    yield* close(child, c, "later answer")
    yield* advance
    yield* Fiber.join(run)
    expect(delivered).toBe(false)
    expect(yield* waits(child)).toStrictEqual([])
  }).pipe(Effect.provide(layer), Effect.provideService(HookTimeout, Duration.millis(100)))
})

it.effect(
  "a nested invokeTool inheriting a stored caller cannot give its enclosing tool the child's answer on recovery",
  () => {
    const entered = gate()
    const leave = gate()
    const nest = fnTool(async (s) => {
      await s.invokeTool("subagent_create", create().arguments)
      entered.release()
      await leave.opened
    })
    const layer = setup([calls("finish", { result: "for the transient caller" })], {
      tools: { nest },
      setup: { provider: new ScriptedProvider([calls("nest"), { text: "done" }]) },
    })
    return Effect.gen(function* () {
      const { id, run } = yield* start
      yield* Effect.raceFirst(
        Effect.promise(() => entered.opened),
        Fiber.join(run),
      )
      const [child] = yield* childRefs(id)
      expect.assert(child, "The nested tool returned without an answered child")
      expect(yield* waits(child.id)).toStrictEqual([])
      yield* RunStore.use((s) => s.recoverThread(id, true))
      expect(yield* results(id)).toMatchObject([{ name: "nest", tool_status: "error", content: CLOSING.lost }])
      leave.release()
      yield* advance
    }).pipe(Effect.ensuring(Effect.sync(leave.release)), Effect.provide(layer))
  },
)

it.effect(
  "a blocking continuation rolls back its admission when an outer crossing is displaced under the write lock",
  () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const child = (yield* seedChild(id)).id
      const source = (yield* createThread("assistant")).id
      const runs = yield* RunStore
      const sql = yield* SqlClient
      const supervisor = yield* ThreadSupervisor
      yield* sql`UPDATE subagents SET blocking=1,parent_communication='explicit' WHERE reference=${child}`
      const live = yield* claim("outer-authority")
      yield* runs.claimDirect(source, live, external)
      yield* sql`CREATE TEMP TABLE cross_fixture(source TEXT,child TEXT)`
      yield* sql`INSERT INTO cross_fixture VALUES (${source},${child})`
      yield* sql`CREATE TEMP TRIGGER lose_source AFTER INSERT ON queue WHEN NEW.thread_id IN (SELECT child FROM cross_fixture)
      BEGIN UPDATE threads SET flow_id='displaced' WHERE id IN (SELECT source FROM cross_fixture); END`
      const call = yield* Effect.forkScoped(
        Effect.result(
          supervisor.control(id).direct(
            {
              name: "subagent_create",
              args: create().arguments,
              from: undefined,
              writeCall: undefined,
              chain: [{ threadId: source, origin: { kind: "flow", flowId: live.flowId } }],
            },
            external,
          ),
        ),
      )
      yield* during(
        call,
        Effect.map(pending(child), (entries) => entries.length > 0),
      )
      expect(yield* pending(child)).toStrictEqual([])
      const outcome = yield* Fiber.join(call)
      const diagnostic = outcome._tag === "Failure" ? outcome.failure.message : outcome.success.error
      expect(diagnostic).toMatch(/execut|flow|superseded|expired|authority/iu)
      expect(yield* row(source)).toMatchObject({ flow_id: live.flowId })
      expect(yield* waits(child)).toStrictEqual([])
    }).pipe(Effect.provide(setup([], {}, true))),
)

for (const backing of ["prompt", "handler"] as const) {
  it.effect(
    `a ${backing} approval gate holds at awaiting_human and resumes the same session on the human answer`,
    () => {
      const child = backing === "handler" ? { sideA: { handler: "approve" } } : {}
      const approve = defineHandler({
        execute: async (s, m) => {
          await (m.metadata?.forwarded_from
            ? s.injectMessage({ role: "assistant", content: "Approve?" })
            : s.stopSession({ result: `accepted ${m.content}` }))
        },
      })
      return Effect.gen(function* () {
        const { id, run } = yield* start
        const sql = yield* SqlClient
        yield* during(
          run,
          Effect.map(sql`SELECT id FROM threads WHERE parent_id=${id} AND session_due='b'`, (r) => r.length === 1),
        )
        const rest = yield* stateAtRest(id)
        expect(rest.children).toMatchObject([{ status: "awaiting_human", blocking: true }])
        const ref = rest.children[0]?.reference
        expect.assert(ref)
        const session = (yield* row(ref))?.session_id
        expect(yield* waits(ref)).toMatchObject([{ session_id: session, outcome: null }])
        expect(yield* results(id)).toStrictEqual([])
        yield* sendMessage(ref, "yes")
        // Local explicit-mode settlement must signal the observer without advancing TestClock to a poll.
        yield* Fiber.join(run)
        expect((yield* results(id))[0]).toMatchObject({ tool_status: "success", content: "accepted yes" })
        expect((yield* storedMessages(ref)).messages).toContainEqual(
          expect.objectContaining({ role: "user", content: "yes" }),
        )
      }).pipe(
        Effect.provide(
          setup([{ text: "Approve?" }, calls("finish", { result: "accepted yes" })], { child, handlers: { approve } }),
        ),
      )
    },
  )
}

it.effect(
  "a WAL answer committed by a separate process is visible on the next 250 ms supervisor tick",
  () =>
    Effect.gen(function* () {
      const s = yield* setupWithPrefix("spindle-cross-wait-")
      const fs = yield* FileSystem.FileSystem
      const layer = setup([{ text: "Approve?" }], {
        child: { name: "approver" },
        setup: {
          side: { subagents: [{ ...relationship, agent: "approver" }] },
          provider: new ScriptedProvider([{ toolCalls: [createCall("approver")] }, { text: "done" }]),
        },
        layer: { filename: s.db },
      })
      yield* Effect.gen(function* () {
        const { id, run } = yield* start
        const sql = yield* SqlClient
        yield* during(
          run,
          Effect.map(sql`SELECT id FROM threads WHERE parent_id=${id} AND session_due='b'`, (r) => r.length === 1),
        )
        const [parked] = yield* sql<{ id: string }>`SELECT id FROM threads WHERE parent_id=${id} AND session_due='b'`
        expect.assert(parked, "The parent finished before its child could be answered remotely")
        yield* fs.writeFileString(
          s.at("remote.json"),
          JSON.stringify({ responses: [calls("finish", { result: "remote commit" })] }),
        )
        const remote = yield* spindle(s.gate, [
          "send",
          parked.id,
          "-m",
          "approve",
          "--db",
          s.db,
          "--dir",
          fixture("subagents"),
          "--script",
          s.at("remote.json"),
        ])
        expect(yield* remote.exit, remote.err.join("\n")).toBe(0)
        expect(yield* waits(parked.id)).toMatchObject([{ outcome: "success", result: "remote commit" }])
        yield* advance
        // No further clock step is available. A slower fallback poll would strand this join.
        yield* Fiber.join(run)
        expect(yield* results(id)).toMatchObject([{ tool_status: "success", content: "remote commit" }])
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  40_000,
)

it.effect("the blocking relationship still bounds user argument validation before creating a wait", () => {
  const entered = gate()
  const leave = gate()
  const layer = setup([], {
    layer: { toolTimeout: (name) => (name === "subagent_create" ? Duration.millis(10) : undefined) },
    setup: {
      prompts: [
        definePrompt({
          name: "worker",
          toolDescription: "Review",
          model: "worker",
          prompt: "Review.",
          requiredSchema: z.object({ topic: z.string() }).superRefine(async () => {
            entered.release()
            await leave.opened
          }),
        }),
      ],
    },
  })
  return Effect.gen(function* () {
    const { id, run } = yield* start
    yield* Effect.raceFirst(
      Effect.promise(() => entered.opened),
      Fiber.join(run),
    )
    yield* TestClock.adjust("11 millis")
    yield* Fiber.join(run)
    expect((yield* results(id))[0]).toMatchObject({
      tool_status: "error",
      content: expect.stringMatching(/validating.*timed out/iu),
    })
    expect(yield* childRefs(id)).toStrictEqual([])
    expect(yield* SqlClient.use((sql) => sql`SELECT wait_id FROM subagent_waits`)).toStrictEqual([])
  }).pipe(Effect.ensuring(Effect.sync(leave.release)), Effect.provide(layer))
})

// A deferred constraint is checked at commit, independent of the order of SQL statements inside the transaction.
it.effect("a create and a continuation commit their wake entry and matching wait in one transaction", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    expect(yield* sql`SELECT name FROM sqlite_master WHERE type='table' AND name='subagent_waits'`).toHaveLength(1)
    yield* sql`CREATE TEMP TABLE admitted_wait(n INTEGER PRIMARY KEY REFERENCES admitted_entry(n) DEFERRABLE INITIALLY DEFERRED)`
    yield* sql`CREATE TEMP TABLE admitted_entry(n INTEGER PRIMARY KEY REFERENCES admitted_wait(n) DEFERRABLE INITIALLY DEFERRED)`
    yield* sql`CREATE TEMP TRIGGER observe_entry AFTER INSERT ON queue WHEN NEW.wake=1 AND
      NEW.thread_id IN (SELECT id FROM threads WHERE parent_id IS NOT NULL)
      BEGIN INSERT INTO admitted_entry VALUES(NEW.seq); END`
    yield* sql`CREATE TEMP TRIGGER observe_wait AFTER INSERT ON subagent_waits
      BEGIN INSERT INTO admitted_wait VALUES(NEW.entry_seq); END`
    const { id, run } = yield* start
    yield* during(
      run,
      Effect.map(sql`SELECT n FROM admitted_wait`, (r) => r.length === 2),
    )
    const [child] = yield* childRefs(id)
    expect.assert(child)
    const rows = yield* sql`SELECT n FROM admitted_wait ORDER BY n`
    expect(rows).toHaveLength(2)
    expect(yield* sql`SELECT n FROM admitted_entry ORDER BY n`).toStrictEqual(rows)
    const c = yield* begin(child.id)
    yield* take(child.id, c)
    yield* take(child.id, c)
    yield* close(child.id, c, "one session")
    yield* advance
    yield* Fiber.join(run)
    expect(yield* waits(child.id)).toStrictEqual([])
  }).pipe(
    Effect.provide(
      concurrent(async (s) => {
        await Promise.all(["one", "two"].map((topic) => s.invokeTool("subagent_create", create(topic).arguments)))
      }),
    ),
  ),
)

it.effect("a runtime-authored retry retains the wait until the successful result insert", () => {
  const attempts: unknown[] = []
  const committed: unknown[] = []
  const retry = Layer.effect(
    MessageStore,
    Effect.gen(function* () {
      const store = yield* MessageStore
      const sql = yield* SqlClient
      return {
        ...store,
        insertMessage: (...args: Parameters<typeof store.insertMessage>) =>
          Effect.gen(function* () {
            const [id, m] = args
            if (m.role === "tool" && m.name === "subagent_create" && (attempts.length || m.tool_status === "success")) {
              attempts.push(
                yield* sql`SELECT w.result FROM subagent_waits w JOIN threads t ON t.id=w.child WHERE t.parent_id=${id}`,
              )
              if (attempts.length === 1) {
                return yield* new ValueNotJson({
                  field: "tool result",
                  path: "error_data",
                  found: "injected invalid data",
                })
              }
            }
            const inserted = yield* store.insertMessage(...args)
            // Read at the successful retry's commit, before the parent's settlement deletes its flow's waits.
            if (attempts.length === 2 && m.role === "tool" && m.name === "subagent_create") {
              committed.push(yield* sql`SELECT count(*) AS remaining FROM subagent_waits`)
            }
            return inserted
          }),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* sendMessage(id, "go")
    expect(attempts).toEqual([[{ result: "actual answer" }], [{ result: "actual answer" }]])
    expect(committed).toEqual([[{ remaining: 0 }]])
    const [answer] = yield* results(id)
    expect(answer).toMatchObject({ tool_status: "error", content: expect.stringContaining("actual answer") })
    expect(answer?.content).toContain("injected invalid data")
    expect(yield* SqlClient.use((sql) => sql`SELECT wait_id FROM subagent_waits`)).toStrictEqual([])
  }).pipe(Effect.provide(setup([calls("finish", { result: "actual answer" })], { layer: { stores: retry } })))
})

it.effect(
  "two handler continuations admitted while a singleton is paused survive a direct close of its old session",
  () => {
    const observed: unknown[] = []
    const layer = concurrent(async (s) => {
      const responses = await Promise.all(
        ["one", "two"].map((topic) => s.invokeTool("subagent_create", create(topic).arguments)),
      )
      observed.push(...responses)
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const { id: child } = yield* seedChild(id)
      const sql = yield* SqlClient
      const runs = yield* RunStore
      yield* sql`UPDATE subagents SET blocking=1,parent_communication='explicit' WHERE reference=${child}`
      yield* runs.admit(
        child,
        { kind: "message", message: { role: "user", content: "earlier" } },
        undefined,
        external,
        false,
        [],
        true,
      )
      const old = yield* begin(child)
      yield* take(child, old)
      yield* park(child, old, "stop_on_response")
      const run = yield* Effect.forkScoped(sendMessage(id, "continue"))
      yield* pendingCount(run, child, 2)
      expect(yield* pending(child)).toHaveLength(2)
      expect(yield* waits(child)).toMatchObject([{ session_id: null }, { session_id: null }])
      const direct = yield* claim("closes-old")
      yield* runs.claimDirect(child, direct, external)
      yield* close(child, direct, "old answer")
      yield* advance
      expect(yield* waits(child)).toMatchObject([1, 2].map(() => ({ session_id: null, outcome: null })))
      for (let i = 0; i < 2; i++) {
        const [entry] = yield* pending(child)
        expect.assert(entry)
        const c = yield* begin(child)
        yield* take(child, c)
        yield* close(child, c, `result for ${entry.payload.content}`)
        yield* advance
      }
      yield* Fiber.join(run)
      expect(observed).toMatchObject([
        { status: "success", result: "result for one" },
        { status: "success", result: "result for two" },
      ])
      expect(yield* childRefs(id)).toEqual([{ id: child }])
    }).pipe(Effect.provide(layer))
  },
)

it.effect("a hook observes its wait already acknowledged when invokeTool returns to user code", () => {
  const observed: unknown[] = []
  let read: () => Promise<unknown> = async () => undefined
  const hook = defineHook({
    id: "ask",
    hook: "before_create_message",
    execute: async (s, m) => {
      if (m.content === "ask from hook") {
        const result = await s.invokeTool("subagent_create", create().arguments)
        observed.push(result)
        if (result.status === "success") {
          observed.push(await read())
        }
      }
      return m
    },
  })
  const layer = setup([calls("finish", { result: "hook answer" })], {
    hooks: [hook],
    setup: { agent: { hooks: ["ask"] }, provider: new ScriptedProvider([{ text: "root done" }]) },
  })
  return Effect.gen(function* () {
    const sql = yield* SqlClient
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    read = () => run(sql`SELECT wait_id FROM subagent_waits`)
    const { id } = yield* createThread("assistant")
    yield* sendMessage(id, "ask from hook")
    expect(observed).toMatchObject([{ status: "success", result: "hook answer" }, []])
    expect(yield* results(id)).toStrictEqual([])
  }).pipe(Effect.provide(layer))
})

// Subagents 4.1: only termination destroys an instance, and blocking is a waiting style, not a lifetime.
for (const blocking of [false, true]) {
  it.effect(`a ${blocking ? "blocking" : "non-blocking"} child's closed session leaves it live and reachable`, () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const run = yield* Effect.forkScoped(sendMessage(id, "go"))
      yield* during(
        run,
        Effect.map(childRefs(id), (rows) => rows.length === 1),
      )
      const [ref] = yield* childRefs(id)
      expect.assert(ref)
      const c = yield* begin(ref.id)
      yield* take(ref.id, c)
      yield* close(ref.id, c, "finished")
      yield* advance
      yield* Fiber.join(run)
      expect(yield* row(ref.id)).toMatchObject({ terminated_at: null, session_id: null })
      const parent = yield* stateAtRest(id)
      expect(parent.children).toMatchObject([{ reference: ref.id, blocking, status: "idle" }])
      const reached = yield* Effect.promise(() =>
        parent.invokeTool("subagent_message", { reference: ref.id, agent: "asker", content: "later" }),
      )
      expect(reached).toMatchObject({ status: "success" })
      expect((yield* row(ref.id))?.terminated_at).toBeNull()
    }).pipe(Effect.provide(setup([], { setup: { side: { subagents: [{ ...relationship, blocking }] } } }, true))),
  )
}

// Subagents 8: a terminated child refuses a new message and starts no execution.
it.effect("a terminated child refuses new messages and starts no run", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const child = (yield* seedChild(id)).id
    const runs = yield* RunStore
    const supervisor = yield* ThreadSupervisor
    // Recheck blocker 5: an ordinary entry admitted before termination is queued work that a claim would start.
    const ordinary = { kind: "message", message: { role: "user", content: "before" } } as const
    const before = yield* runs.admit(child, ordinary, undefined, external)
    const stamp = yield* runs.terminate(child, external)
    const message = { kind: "message", message: { role: "user", content: "after" } } as const
    const queued = yield* Effect.result(runs.admit(child, message, undefined, external))
    expect(queued._tag === "Failure" && queued.failure._tag).toBe("ThreadTerminated")
    const sent = yield* Effect.result(supervisor.send(child, "after"))
    expect(sent._tag === "Failure" && sent.failure._tag).toBe("ThreadTerminated")
    const direct = yield* Effect.result(runs.claimDirect(child, yield* claim("after-termination"), external))
    expect(direct._tag === "Failure" && direct.failure._tag).toBe("ThreadTerminated")
    expect(yield* runs.claim(child, yield* claim("queued-after-termination"))).toBe(false)
    expect((yield* pending(child)).map((entry) => entry.seq)).toStrictEqual([before.queued.seq])
    expect(yield* row(child)).toMatchObject({ terminated_at: stamp, run_state: "idle" })
    expect((yield* storedMessages(child)).messages).toStrictEqual([])
  }).pipe(Effect.provide(setup())),
)

it.effect("a hook that expires during its wait's acknowledgement gets the expiry error and no answer", () => {
  const acknowledging = gate()
  const release = gate()
  const observed: unknown[] = []
  const hook = defineHook({
    id: "ask",
    hook: "before_create_message",
    execute: async (s, m) => {
      if (m.content === "ask from hook") {
        await s.invokeTool("subagent_create", create().arguments).then(
          (result) => observed.push(result),
          () => observed.push("rejected"),
        )
      }
      return m
    },
  })
  const delayed = Layer.effect(
    SubagentStore,
    SubagentStore.use((store) =>
      Effect.succeed({
        ...store,
        acknowledgeWait: (...args: Parameters<typeof store.acknowledgeWait>) =>
          Effect.andThen(
            Effect.sync(() => acknowledging.release()),
            Effect.andThen(
              Effect.promise(() => release.opened),
              store.acknowledgeWait(...args),
            ),
          ),
      }),
    ),
  ).pipe(Layer.provideMerge(inMemory))
  const layer = setup([calls("finish", { result: "hook answer" })], {
    hooks: [hook],
    setup: { agent: { hooks: ["ask"] }, provider: new ScriptedProvider([{ text: "root done" }]) },
    layer: { stores: delayed },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const run = yield* Effect.forkScoped(sendMessage(id, "ask from hook"))
    yield* Effect.promise(() => acknowledging.opened)
    yield* TestClock.adjust("101 millis")
    release.release()
    yield* Fiber.join(run)
    expect(observed).toStrictEqual(["rejected"])
  }).pipe(
    Effect.ensuring(Effect.sync(release.release)),
    Effect.provide(layer),
    Effect.provideService(HookTimeout, Duration.millis(100)),
  )
})

it.effect("limit settlement redacts the eligible last reply before storing the wait answer", () =>
  Effect.gen(function* () {
    const { id, child, run } = yield* admitted
    const c = yield* begin(child)
    yield* take(child, c)
    const text = "draft restricted-value"
    const m = yield* MessageStore.use((s) =>
      s.insertMessage(
        child,
        { id: crypto.randomUUID(), created_at: 1, role: "assistant", content: text },
        { kind: "flow", flowId: c.flowId },
      ),
    )
    const state = yield* stateAtRest(child)
    yield* Effect.promise(() => state.setEnv("PRIVATE", "restricted-value", { type: "secret" }))
    const sql = yield* SqlClient
    const runs = yield* RunStore
    const expected = limitText(child, "draft [redacted]")
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* runs.settle(
          child,
          c,
          { state: "idle", reason: "max_session_turns" },
          { continueIfQueued: false, closing: "", upward: { secrets, reply: { seq: m.seq, text } } },
        )
        expect(yield* waits(child)).toMatchObject([{ outcome: "limit", result: expected }])
      }),
    )
    yield* advance
    yield* Fiber.join(run)
    expect((yield* results(id))[0]).toMatchObject({ tool_status: "error", content: expected })
  }).pipe(Effect.provide(setup([], {}, true))),
)

for (const cut of ["inserted", "recovered", "terminated"] as const) {
  it.effect(`a ${cut} parent's stored answer redacts the parent's own secret`, () =>
    Effect.gen(function* () {
      const token = "parent-only-canary"
      const { id } = yield* createThread("assistant")
      const parent = yield* stateAtRest(id)
      yield* Effect.promise(() => parent.setEnv("PRIVATE", token, { type: "secret" }))
      const run = yield* Effect.forkScoped(Effect.exit(sendMessage(id, "go")))
      yield* during(
        run,
        Effect.map(childRefs(id), (rows) => rows.length === 1),
      )
      const [ref] = yield* childRefs(id)
      expect.assert(ref)
      const c = yield* begin(ref.id)
      yield* take(ref.id, c)
      const runs = yield* RunStore
      yield* (yield* SqlClient).withTransaction(
        Effect.gen(function* () {
          yield* close(ref.id, c, `answer ${token}`)
          if (cut === "recovered") {
            yield* runs.recoverThread(id, true)
          }
          if (cut === "terminated") {
            yield* runs.terminate(id, external)
          }
        }),
      )
      yield* advance
      yield* Fiber.join(run)
      expect((yield* results(id))[0]).toMatchObject({ tool_status: "success", content: "answer [redacted]" })
    }).pipe(Effect.provide(setup([], {}, true))),
  )
}

// Recheck blocker 1: a text row whose name the parent's definitions declare secret is secret to the parent, so a repair
// made after the parent's run is gone still redacts it.
const declaredCatalog = { name: "CATALOG", type: "secret", required: false, description: "fixture" } as const
for (const cut of ["inserted", "recovered", "terminated"] as const) {
  it.effect(`a ${cut} parent's stored answer redacts a text row the parent declares secret`, () =>
    Effect.gen(function* () {
      const token = "declared-catalog-canary"
      const { id } = yield* createThread("assistant")
      const parent = yield* stateAtRest(id)
      yield* Effect.promise(() => parent.setEnv("CATALOG", token, { type: "text" }))
      expect(yield* Effect.promise(() => parent.envType("CATALOG"))).toBe("secret")
      const run = yield* Effect.forkScoped(Effect.exit(sendMessage(id, "go")))
      yield* during(
        run,
        Effect.map(childRefs(id), (rows) => rows.length === 1),
      )
      const [ref] = yield* childRefs(id)
      expect.assert(ref)
      const c = yield* begin(ref.id)
      yield* take(ref.id, c)
      const runs = yield* RunStore
      yield* (yield* SqlClient).withTransaction(
        Effect.gen(function* () {
          yield* close(ref.id, c, `answer ${token}`)
          if (cut === "recovered") {
            yield* runs.recoverThread(id, true)
          }
          if (cut === "terminated") {
            yield* runs.terminate(id, external)
          }
        }),
      )
      yield* advance
      yield* Fiber.join(run)
      expect((yield* results(id))[0]).toMatchObject({ tool_status: "success", content: "answer [redacted]" })
    }).pipe(Effect.provide(setup([], { setup: { prompt: { variables: [declaredCatalog] } } }, true))),
  )
}

// M3b-4: a value only the tree's admissions sealed, as one rotated away since, is redacted from a repaired answer, which
// recovery writes from the store alone, as spindle recover does with no registry.
for (const cut of ["recovered", "terminated"] as const) {
  it.effect(`M3b-4 a ${cut} parent's stored answer redacts a value only its tree's admissions sealed`, () =>
    Effect.gen(function* () {
      const token = "sealed-admission-canary"
      const { id } = yield* createThread("assistant")
      const sql = yield* SqlClient
      yield* sql.withTransaction(classify(sql, id, new Set([token])))
      const run = yield* Effect.forkScoped(Effect.exit(sendMessage(id, "go")))
      yield* during(
        run,
        Effect.map(childRefs(id), (rows) => rows.length === 1),
      )
      const [ref] = yield* childRefs(id)
      expect.assert(ref)
      const c = yield* begin(ref.id)
      yield* take(ref.id, c)
      const runs = yield* RunStore
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* close(ref.id, c, `answer ${token}`)
          yield* cut === "recovered" ? runs.recoverThread(id, true) : runs.terminate(id, external)
        }),
      )
      yield* advance
      yield* Fiber.join(run)
      expect((yield* results(id))[0]).toMatchObject({ tool_status: "success", content: "answer [redacted]" })
    }).pipe(Effect.provide(setup([], {}, true))),
  )
}

it.effect("a lost parent's unanswered call on a separately terminated child gets the unknown-outcome error", () =>
  Effect.gen(function* () {
    const { id, child, run } = yield* admitted
    const c = yield* begin(child)
    yield* take(child, c)
    const runs = yield* RunStore
    yield* (yield* SqlClient).withTransaction(
      Effect.gen(function* () {
        yield* runs.terminate(child, external)
        expect((yield* waits(child))[0]?.outcome).toBeNull()
        yield* runs.recoverThread(id, true)
      }),
    )
    yield* advance
    yield* Effect.exit(Fiber.join(run))
    expect((yield* results(id))[0]).toMatchObject({ tool_status: "error", content: CLOSING.lost })
  }).pipe(Effect.provide(setup([], {}, true))),
)

it.effect("review R10 a send whose admission check fails is refused inside the admission and admits nothing", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const supervisor = yield* ThreadSupervisor
    const refused = yield* Effect.result(supervisor.send(id, "stale answer", { admitIf: Effect.succeed(false) }))
    expect(refused._tag === "Failure" && refused.failure._tag).toBe("QueueRefused")
    expect(yield* pending(id)).toStrictEqual([])
    expect((yield* storedMessages(id)).messages).toStrictEqual([])
    yield* supervisor.send(id, "current answer", { admitIf: Effect.succeed(true) })
    expect((yield* storedMessages(id)).messages).toContainEqual(
      expect.objectContaining({ role: "user", content: "current answer" }),
    )
  }).pipe(Effect.provide(setup([], { setup: { provider: new ScriptedProvider([{ text: "ok" }]) } }))),
)

// Fix round 3, item 2: the first Ctrl-C still starts a child that an unanswered local wait depends on, read at the claim.
// Once the wait holds its answer, a later entry for that child stays queued, though the waiting call has not returned.
it.effect("after the first Ctrl-C an answered wait's child keeps a later entry queued and does not start", () => {
  const entered = gate()
  const proceed = gate()
  const follow = defineHook({
    id: "follow",
    hook: "after_subagent_created",
    execute: async (_s, child) => {
      entered.release()
      await proceed.opened
      await child.queueMessage({ role: "user", content: "second assignment" })
    },
  })
  const steps = [calls("finish", { result: "first done" }), calls("finish", { result: "second done" })]
  return Effect.gen(function* () {
    const { id, run, child } = yield* admitted
    yield* Effect.promise(() => entered.opened)
    yield* during(
      run,
      Effect.map(waits(child), ([wait]) => wait?.outcome === "success"),
    )
    expect(yield* (yield* ThreadSupervisor).stopAll).toBe(true)
    proceed.release()
    yield* Fiber.join(run)
    expect((yield* results(id))[0]).toMatchObject({ tool_status: "success", content: "first done" })
    expect((yield* pending(child)).map((entry) => entry.payload.content)).toStrictEqual(["second assignment"])
    expect(yield* row(child)).toMatchObject({ run_state: "idle", run_reason: "session_stop" })
    expect((yield* storedMessages(child)).messages.map((message) => message.content)).not.toContain("second assignment")
  }).pipe(Effect.provide(setup(steps, { hooks: [follow], setup: { agent: { hooks: ["follow"] } } })))
})
