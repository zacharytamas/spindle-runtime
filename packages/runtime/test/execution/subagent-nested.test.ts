import { expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineModel, definePrompt } from "@standardagents/spec"
import type { ThreadState, ToolResult } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { ScriptStep } from "#conformance/ScriptedProvider.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { createCall, invoke, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, fnTool, resultText } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const make = (agent: string, name: string) =>
  createCall(agent, name, agent === "researcher" ? { topic: "test" } : {}).arguments
const model = (name: string, p: ScriptedProvider) => defineModel({ name, model: name, provider: p.factory })
const prompt = (name: string, tools: string[]) =>
  definePrompt({ name, model: name, prompt: "Run the requested tool.", toolDescription: name, tools })
const nested = (
  action: (s: ThreadState) => Promise<void>,
  steps: ScriptStep[] = [calls("probe"), { text: "nested done" }],
  extra: Partial<ExtendedSetup> = {},
) => {
  const base = treeSetup(
    {
      byModel: {
        lead: { responses: [calls("inner"), ...Array.from({ length: 8 }, () => ({ text: "lead done" }))] },
        asker: { responses: [calls("finish"), { text: "ready" }] },
      },
    },
    { tools: { probe: fnTool(action), finish: fnTool((s) => s.stopSession({ result: "child result" })) } },
  )
  const p = new ScriptedProvider(steps)
  const setup: ExtendedSetup = {
    ...base.setup,
    prompt: { tools: ["inner"] },
    models: [...(base.setup.models ?? []), model("inner", p)],
    prompts: [...(base.setup.prompts ?? []), prompt("inner", ["probe"])],
    ...extra,
  }
  return { setup, p, layer: makeLayer(setup) }
}
const children = (id: string) =>
  SqlClient.use(
    (sql) =>
      sql<{
        reference: string
        side: string
        relationship: string
        thread_name: string
      }>`SELECT s.reference,s.side,s.relationship,s.thread_name FROM subagents s JOIN threads t ON t.id=s.reference WHERE t.parent_id=${id} ORDER BY t.rowid`,
  )

it.effect("trail 2026-12-02 nested code lists, creates, messages and queues children with the owning side A", () => {
  const observed: ToolResult[] = []
  const env = nested(async (s) => {
    const created = await s.invokeTool("subagent_create", make("asker", "direct"))
    observed.push(created)
    if (created.status !== "success") {
      return
    }
    expect.assert(created.result)
    const ref = JSON.parse(created.result).reference
    observed.push(
      await s.invokeTool("subagents", {}),
      await s.invokeTool("subagent_message", { agent: "asker", reference: ref, content: "finish" }),
    )
    await s.queueTool("subagent_create", make("work_notes", "queued"))
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* sendMessage(id, "go")
    expect(observed).toMatchObject([{ status: "success" }, { status: "success" }, { status: "success" }])
    const list = yield* children(id)
    expect(list).toMatchObject([
      { side: "a", thread_name: "direct" },
      { side: "a", thread_name: "queued" },
    ])
    const [child] = list
    expect.assert(child)
    const ref = child.reference
    yield* settled(ref)
    yield* settled(id)
    expect((yield* storedMessages(id)).messages.filter((m) => m.subagent_id === ref)).toMatchObject([
      { role: "user", content: resultText(ref, "child result") },
    ])
  }).pipe(Effect.provide(env.layer))
})

it.effect("row 27 the nested model cannot create a child that its own tool code can create", () => {
  const env = nested(
    async (s) => {
      await s.invokeTool("subagent_create", make("asker", "code"))
    },
    [calls("subagent_create", make("asker", "model")), calls("probe"), { text: "done" }],
  )
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* sendMessage(id, "go")
    expect(env.p.requests).toHaveLength(3)
    for (const req of env.p.requests) {
      expect(req.tools?.map((t) => t.function.name)).toStrictEqual(["probe"])
    }
    expect(
      (yield* storedMessages(id)).messages.find((m) => m.depth === 1 && m.name === "subagent_create"),
    ).toMatchObject({ tool_status: "error", content: expect.stringContaining("does not offer") })
    expect(yield* children(id)).toMatchObject([{ thread_name: "code" }])
  }).pipe(Effect.provide(env.layer))
})

it.effect(
  "row 28 nested code sees hidden relationships and rechecks the owning side's optional flag on each call",
  () => {
    const outcomes: ToolResult[] = []
    const env = nested(async (s) => {
      outcomes.push(
        await s.invokeTool("subagent_create", make("watcher", "hidden")),
        await s.invokeTool("subagent_create", make("helper", "disabled")),
      )
      await s.setEnv("HELPER_ON", "yes", { type: "text" })
      outcomes.push(await s.invokeTool("subagent_create", make("helper", "enabled")))
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* sendMessage(id, "go")
      expect(outcomes).toMatchObject([{ status: "success" }, { status: "error" }, { status: "success" }])
      expect(yield* children(id)).toMatchObject([
        { relationship: "watcher", thread_name: "hidden" },
        { relationship: "helper", thread_name: "enabled" },
      ])
    }).pipe(Effect.provide(env.layer))
  },
)

it.effect("section 9 a prompt two levels deep can create through the outer side's relationships", () => {
  let result: ToolResult | undefined
  const env = nested(
    async (s) => {
      result = await s.invokeTool("subagent_create", make("asker", "deep"))
    },
    [calls("inner2"), { text: "first done" }],
  )
  const deeper = new ScriptedProvider([calls("probe"), { text: "second done" }])
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* sendMessage(id, "go")
    expect(result).toMatchObject({ status: "success" })
    expect(yield* children(id)).toMatchObject([{ side: "a", thread_name: "deep" }])
  }).pipe(
    Effect.provide(
      makeLayer({
        ...env.setup,
        prompts: [
          ...(env.setup.prompts ?? []).filter((p) => p.name !== "inner"),
          prompt("inner", ["inner2"]),
          prompt("inner2", ["probe"]),
        ],
        models: [...(env.setup.models ?? []), model("inner2", deeper)],
      }),
    ),
  )
})

it.effect("section 9 a handler-queued prompt can create a researcher on side B", () => {
  let result: ToolResult | undefined
  const env = nested(async (s) => {
    result = await s.invokeTool("subagent_create", make("researcher", "delegated"))
  })
  const handler = defineHandler({
    execute: async (s, m) => {
      if (m.content === "delegate") {
        await s.queueTool("inner", {})
      }
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("relay")
    yield* sendMessage(id, "delegate")
    expect(result).toMatchObject({ status: "success" })
    expect(yield* children(id)).toMatchObject([{ side: "b", relationship: "researcher" }])
  }).pipe(
    Effect.provide(
      makeLayer({
        ...env.setup,
        agents: [
          ...(env.setup.agents ?? []),
          defineAgent({
            name: "relay",
            sideA: { human: true },
            sideB: { handler: "delegate", subagents: [{ agent: "researcher" }] },
          }),
        ],
        handlers: { delegate: handler },
      }),
    ),
  )
})

it.effect("section 9 nested code resolves subagents exactly when its owning side has a relationship", () =>
  Effect.gen(function* () {
    for (const declared of [false, true]) {
      let result: ToolResult | undefined
      const env = nested(
        async (s) => {
          result = await s.invokeTool("subagents", {})
        },
        undefined,
        { side: { stopOnResponse: true, subagents: declared ? [{ agent: "asker" }] : [] } },
      )
      yield* Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* sendMessage(id, "go")
        expect(result).toMatchObject(
          declared
            ? { status: "success" }
            : { status: "error", error: expect.stringContaining("No tool named subagents is defined") },
        )
        expect(yield* children(id)).toStrictEqual([])
      }).pipe(Effect.provide(env.layer))
    }
  }),
)

it.effect(
  "row 35 a nested side A callback queueing while B is current records A and drains through A's relationships",
  () => {
    const entered = gate()
    const release = gate()
    const onB = gate()
    const queued = gate()
    const resumeB = gate()
    let queueError: unknown
    let side: string | undefined
    const env = nested(async (s) => {
      entered.release()
      await release.opened
      side = s.execution?.currentSide
      try {
        await s.queueTool("subagent_create", make("only_a", "from A"))
      } catch (error) {
        queueError = error
      } finally {
        queued.release()
      }
    })
    const b = new ScriptedProvider([
      async () => {
        onB.release()
        await resumeB.opened
        return { text: "back to A" }
      },
      { text: "park" },
    ])
    const launch = fnTool(async (s) => {
      void s.invokeTool("inner", {}).catch(() => {})
      await entered.opened
    })
    const end = fnTool((s) => s.stopSession())
    const a = new ScriptedProvider([calls("launch"), { text: "turn B" }, calls("end"), calls("end")])
    const setup: ExtendedSetup = {
      ...env.setup,
      provider: a,
      tools: { ...env.setup.tools, launch, end },
      prompt: { tools: ["launch", "inner", "end"] },
      agent: {
        sideA: { prompt: "assistant", stopOnResponse: true, subagents: [{ agent: "asker", as: "only_a" }] },
        sideB: { prompt: "b", stopOnResponse: true, subagents: [{ agent: "notes", as: "only_b" }] },
      },
      prompts: [...(env.setup.prompts ?? []), prompt("b", [])],
      models: [...(env.setup.models ?? []), model("b", b)],
    }
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const run = yield* Effect.forkScoped(sendMessage(id, "go"))
      const sql = yield* SqlClient
      yield* Effect.promise(() => onB.opened)
      try {
        release.release()
        yield* Effect.promise(() => queued.opened)
        expect(side).toBe("b")
        expect(queueError).toBeUndefined()
        expect(
          yield* sql`SELECT json_extract(payload,'$.side') AS side FROM queue WHERE thread_id=${id} AND kind='tool'`,
        ).toEqual([{ side: "a" }])
      } finally {
        resumeB.release()
      }
      yield* Fiber.join(run)
      const list = yield* children(id)
      expect(list).toMatchObject([{ side: "a", relationship: "only_a" }])
      const [child] = list
      expect.assert(child)
      const ref = child.reference
      yield* settled(ref)
      yield* invoke(ref, "finish")
      yield* settled(id)
      expect((yield* storedMessages(id)).messages.find((m) => m.subagent_id === ref)).toMatchObject({ role: "user" })
    }).pipe(Effect.provide(makeLayer(setup)))
  },
)
