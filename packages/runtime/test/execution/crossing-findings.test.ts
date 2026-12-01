import { expect, it } from "@effect/vitest"
import { defineAgent, defineModel, definePrompt, defineTool, type ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import {
  childHandle,
  createChild,
  invoke,
  relationships,
  settled,
  treeSetup,
} from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

// GPT-6.2 Astra's design review of 56df693, findings 1 to 9. Each test fails at the commit before its fix.

const queued = (threadId: string) =>
  SqlClient.use(
    (sql) => sql<{ payload: string }>`SELECT payload FROM queue WHERE thread_id=${threadId} AND kind='tool'`,
  )

it.effect(
  "finding 1 rule C15 a relayed queueTool compares the resolved callables of uses, lifecycle tools included",
  () => {
    const outcomes: Record<string, string> = {}
    const relay = defineTool({
      description: "Queue tools on each child through its handle",
      uses: ["send", "subagent_create"],
      execute: async (s: ThreadState) => {
        for (const entry of s.children) {
          const child = await childHandle(s, entry.reference)
          for (const name of ["send", "subagents", "subagent_create"])
            outcomes[`${entry.relationship}:${name}`] = await attempt(() => child.queueTool(name, {}))
        }
        return ok("queued")
      },
    })
    const send = defineTool({ description: "The parent's send", execute: async () => ok("parent send") })
    const kidSend = defineTool({ description: "The child package's send", execute: async () => ok("kid send") })
    const kid = new ScriptedProvider([{ text: "kid reply" }])
    const base = treeSetup({}, { tools: { relay, send } })
    const layer = makeLayer({
      ...base.setup,
      side: { subagents: [...relationships, { agent: "kid/worker", as: "kid" }] },
      agents: (base.setup.agents ?? []).map((agent) =>
        agent.name === "asker"
          ? defineAgent({ ...agent, sideA: { prompt: "asker", stopOnResponse: true, subagents: [{ agent: "notes" }] } })
          : agent,
      ),
      packages: [
        {
          packageId: "kid",
          entryAgents: ["worker"],
          agents: [
            defineAgent({ name: "worker", sideA: { prompt: "worker", stopOnResponse: true }, sideB: { human: true } }),
          ],
          prompts: [definePrompt({ name: "worker", toolDescription: "worker", model: "kid", prompt: "Work." })],
          models: [defineModel({ name: "kid", model: "kid", provider: kid.factory })],
          tools: { send: kidSend },
        },
      ],
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const asker = yield* createChild(id, "asker")
      const worker = yield* createChild(id, "kid", "w1", {})
      yield* settled(asker)
      yield* settled(worker)
      const result = yield* invoke(id, "relay")
      expect(result, result.error).toMatchObject({ status: "success" })
      // The child package's send is a different tool from the parent's send, and subagents is not in uses.
      expect(outcomes).toMatchObject({
        "kid:send": "QueueRefused",
        "asker:send": "done",
        "asker:subagents": "QueueRefused",
        "asker:subagent_create": "done",
      })
      expect((yield* queued(worker)).map((row) => JSON.parse(row.payload).toolName)).toEqual([])
      expect((yield* queued(asker)).map((row) => JSON.parse(row.payload).toolName)).toEqual(["send", "subagent_create"])
    }).pipe(Effect.provide(layer))
  },
)

// A researcher whose side A schema is the given topic schema.
const researcherWith = (topic: z.ZodType<string>) => {
  const base = treeSetup()
  return makeLayer({
    ...base.setup,
    prompts: (base.setup.prompts ?? []).map((prompt) =>
      prompt.name === "researcher" ? definePrompt({ ...prompt, requiredSchema: z.object({ topic }) }) : prompt,
    ),
  })
}

const children = (parentId: string) => SqlClient.use((sql) => sql`SELECT id FROM threads WHERE parent_id=${parentId}`)

it.effect("finding 2 rule 13 a local create validates the redacted snapshot of the parent's arguments", () => {
  const secret = "parent-secret-7731"
  const seen: Array<string> = []
  // Lowercase words only, so the raw value passes and its redaction does not.
  const topic = z.string().refine((value) => {
    seen.push(value)
    return /^[a-z0-9 -]+$/.test(value)
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    yield* Effect.promise(() => root.setEnv("PARENT_TOKEN", secret, { type: "secret" }))
    const result = yield* Effect.promise(() =>
      root.invokeTool("subagent_create", { agent: "researcher", name: "r", arguments: { topic: `about ${secret}` } }),
    )
    expect(seen.filter((value) => value.includes(secret))).toEqual([])
    expect(result).toMatchObject({ status: "error", error_code: "subagent_arguments_required" })
    expect(result.error_data).toEqual({ missing: [], invalid: ["topic"] })
    expect(yield* children(id)).toEqual([])
  }).pipe(Effect.provide(researcherWith(topic)))
})

it.effect("finding 2 rule 13 a create whose arguments gain a secret during validation creates nothing", () => {
  const late = "late-parent-secret-2208"
  const entered = gate()
  const release = gate()
  const topic = z.string().refine(async () => {
    entered.release()
    await release.opened
    return true
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    const pending = root.invokeTool("subagent_create", {
      agent: "researcher",
      name: "r",
      arguments: { topic: `about ${late}` },
    })
    yield* Effect.promise(() => entered.opened)
    try {
      yield* Effect.promise(() => root.setEnv("LATE_TOKEN", late, { type: "secret" }))
    } finally {
      release.release()
    }
    const result = yield* Effect.promise(() => pending)
    expect(result.status).toBe("error")
    expect(JSON.stringify(result)).not.toContain(late)
    expect(yield* children(id)).toEqual([])
  }).pipe(Effect.provide(researcherWith(topic)))
})
