import { expect, it } from "@effect/vitest"
import { defineAgent, definePrompt, defineTool } from "@standardagents/spec"
import { ConfigProvider, Effect, Layer, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, ok } from "#conformance/scenarios/harness.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { startRun } from "#runtime/scripts/store-fixtures.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external, type WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { classify, family, recordAdmissions, secret } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

it.effect("C32: a retained file writer uses the new agent's declared secret names after handoff", () => {
  const { setup } = treeSetup()
  const layer = makeLayer({
    ...setup,
    agents: (setup.agents ?? []).map((a) =>
      a.name === "notes" ? defineAgent({ ...a, name: "successor", exposeAsTool: true }) : a,
    ),
    prompts: (setup.prompts ?? []).map((p) =>
      p.name === "notes"
        ? definePrompt({
            ...p,
            variables: [{ name: "NEW_LABEL", type: "secret", required: false, description: "Private in notes" }],
          })
        : p,
    ),
  })
  return Effect.gen(function* () {
    const { ref, live, own } = yield* family
    expect(yield* Effect.promise(() => own.invokeTool("successor", {}))).toMatchObject({ status: "success" })
    expect((yield* row(ref))?.agent_id).toBe("successor")
    const other = yield* stateAtRest(ref)
    yield* Effect.promise(() => other.setEnv("NEW_LABEL", secret, { type: "text" }))
    const sql = yield* SqlClient
    expect(yield* sql`SELECT type FROM thread_env WHERE thread_id=${ref} AND name='NEW_LABEL'`).toEqual([
      { type: "text" },
    ])
    yield* Effect.promise(() => live.writeFile("/public", "public", "text/plain"))
    const tag = yield* Effect.promise(() => attempt(() => live.writeFile("/private", secret, "text/plain")))
    expect({ tag, file: yield* Effect.promise(() => other.statFile("/private")) }).toEqual({
      tag: "SecretInValue",
      file: null,
    })
  }).pipe(Effect.provide(layer))
})

// Fix round 1, S6: the agent the gate read decides the call's policy, for a synchronous member too.
it.effect("C32: a retained handle's synchronous queueTool uses the new agent's declared secret names", () => {
  const { setup } = treeSetup(
    {},
    { tools: { noop: defineTool({ description: "No operation", execute: async () => ok("done") }) } },
  )
  const layer = makeLayer({
    ...setup,
    agents: (setup.agents ?? []).map((a) =>
      a.name === "notes" ? defineAgent({ ...a, name: "successor", exposeAsTool: true }) : a,
    ),
    prompts: (setup.prompts ?? []).map((p) =>
      p.name === "notes"
        ? definePrompt({
            ...p,
            variables: [{ name: "NEW_LABEL", type: "secret", required: false, description: "classified fixture" }],
          })
        : p,
    ),
  })
  return Effect.gen(function* () {
    const { ref, live, own } = yield* family
    expect(yield* Effect.promise(() => own.invokeTool("successor", {}))).toMatchObject({ status: "success" })
    const separate = yield* stateAtRest(ref)
    yield* Effect.promise(() => separate.setEnv("NEW_LABEL", "audit-fixture-label", { type: "text" }))
    const admissions = yield* recordAdmissions
    // The fixture names no tool, so a QueueRefused diagnostic would print it.
    expect(() => live.queueTool("audit-fixture-label", {})).toThrow(
      expect.objectContaining({ _tag: "SecretInValue", message: expect.not.stringContaining("audit-fixture-label") }),
    )
    expect(yield* admissions(ref)).toEqual([])
  }).pipe(Effect.provide(layer))
})

for (const operation of ["insertMessage", "updateMessage", "setAgent"] as const) {
  it.effect(`C38: ${operation} rolls back if its last change loses a chain link`, () =>
    Effect.gen(function* () {
      const { id, ref } = yield* family
      const messages = yield* MessageStore
      const threads = yield* ThreadStore
      const sql = yield* SqlClient
      const flowId = crypto.randomUUID()
      yield* startRun(id, { holder: "test", flowId })
      const origin: WriteOrigin = {
        kind: "handle",
        flowId: null,
        terminated: null,
        expired: () => false,
        chain: [{ threadId: id, origin: { kind: "flow", flowId } }],
      }
      const msg = (id: string) => ({ id, role: "user" as const, content: "original", created_at: 1 })
      yield* messages.insertMessage(ref, msg("seed"), external)
      const change = (marker: string) =>
        Effect.gen(function* () {
          if (operation === "insertMessage")
            return yield* Effect.asVoid(messages.insertMessage(ref, msg(marker), origin))
          if (operation === "updateMessage")
            return yield* Effect.asVoid(messages.updateMessage(ref, "seed", { content: marker }, origin))
          return yield* threads.setAgent(ref, marker, { marker }, origin, null)
        })
      yield* change("control")
      const snapshot =
        () => sql`SELECT agent_id, arguments, (SELECT json_group_array(json_array(id,content) ORDER BY seq)
        FROM messages WHERE thread_id=${ref}) AS messages FROM threads WHERE id=${ref}`
      const before = yield* snapshot()
      // A trigger makes the loss happen strictly after the SQL mutation, regardless of how many pre-checks it ran.
      const event = {
        insertMessage: "INSERT ON messages",
        updateMessage: "UPDATE OF content ON messages",
        setAgent: "UPDATE OF agent_id ON threads",
      }[operation]
      yield* sql.unsafe(
        `CREATE TEMP TRIGGER lose_link AFTER ${event} BEGIN UPDATE threads SET flow_id='replacement' WHERE id='${id}'; END`,
      )
      const changed = yield* Effect.result(change("late"))
      expect({
        outcome: Result.isFailure(changed) ? changed.failure._tag : "committed",
        stored: yield* snapshot(),
        sourceFlow: (yield* row(id))?.flow_id,
      }).toEqual({ outcome: "HandleExpired", stored: before, sourceFlow: flowId })
    }).pipe(Effect.provide(treeSetup().layer)),
  )
}

it.effect("C36: queueTool refuses a classified name before formatting an invalid-arguments diagnostic", () =>
  Effect.gen(function* () {
    const { own, id, ref } = yield* family
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    const admissions = yield* recordAdmissions
    yield* Effect.sync(() => parent.queueTool("subagents", {}))
    yield* settled(id)
    const separate = yield* stateAtRest(ref)
    yield* Effect.promise(() => classify(separate, "subagents"))
    // A JavaScript caller can supply a primitive as the argument record.
    expect(() => Reflect.apply(parent.queueTool, parent, ["subagents", 42])).toThrow(
      expect.objectContaining({ _tag: "SecretInValue", message: expect.not.stringContaining("subagents") }),
    )
    expect((yield* admissions(id)).filter((r) => r.kind === "tool")).toHaveLength(1)
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 2, T5: a synchronous member completes with the declarations of the agent its gate identified, or refuses
// before any admission. Here the new agent's declarations need an asynchronous configuration read, so a synchronous
// queueTool refuses and agentId reports the new agent. After an await the same call admits under the new policy.
it.effect("C32: a synchronous member refuses when its gate's agent cannot be classified synchronously", () => {
  const noop = defineTool({ description: "Acknowledge", execute: async () => ok("acknowledged") })
  const { setup } = treeSetup({}, { tools: { noop } })
  const project = {
    ...setup,
    agents: (setup.agents ?? []).map((agent) =>
      agent.name === "notes" ? defineAgent({ ...agent, name: "successor", exposeAsTool: true }) : agent,
    ),
    prompts: (setup.prompts ?? []).map((p) =>
      p.name === "notes"
        ? definePrompt({
            ...p,
            variables: [
              { name: "BANNER", type: "secret", required: false, description: "Optional heading" },
              { name: "POLICY_SAMPLE", type: "secret", required: false, description: "Review fixture" },
            ],
          })
        : p,
    ),
  }
  let asynchronous = false,
    reads = 0
  const settings = ConfigProvider.make((path) => {
    if (asynchronous && path.includes("BANNER")) {
      reads++
      return Effect.promise(() => Promise.resolve(undefined))
    }
    return Effect.undefined
  })
  const sample = "test-policy-membership"
  let covered: boolean | undefined
  const stores = Layer.effect(
    RunStore,
    Effect.gen(function* () {
      const store = yield* RunStore
      return {
        ...store,
        refuseHeld: (origin: Parameters<typeof store.refuseHeld>[0], ...data: ReadonlyArray<unknown>) =>
          Effect.gen(function* () {
            if (data[0] === "noop") covered = (yield* store.fullSet(origin)).has(sample)
            yield* store.refuseHeld(origin, ...data)
          }),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { ref, live, own } = yield* family
    expect(yield* Effect.promise(() => own.invokeTool("successor", {}))).toMatchObject({ status: "success" })
    expect((yield* row(ref))?.agent_id).toBe("successor")
    const separate = yield* stateAtRest(ref)
    yield* Effect.promise(() => separate.setEnv("POLICY_SAMPLE", sample, { type: "text" }))
    asynchronous = true
    const admissions = yield* recordAdmissions
    const visible = live.agentId
    expect(() => live.queueTool("noop", {})).toThrow(expect.objectContaining({ _tag: "DeclarationsPending" }))
    expect({ reads: reads > 0, visible, covered, admitted: yield* admissions(ref) }).toEqual({
      reads: true,
      visible: "successor",
      covered: undefined,
      admitted: [],
    })
    yield* Effect.promise(() => live.getValue("after-an-await"))
    live.queueTool("noop", {})
    expect({ covered, admitted: (yield* admissions(ref)).length }).toEqual({ covered: true, admitted: 1 })
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, settings),
    Effect.provide(makeLayer(project, { stores })),
  )
})
