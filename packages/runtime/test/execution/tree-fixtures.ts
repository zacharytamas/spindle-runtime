import { defineAgent, defineModel, definePrompt, ProviderError } from "@standardagents/spec"
import type { SubagentRelationship, ThreadState } from "@standardagents/spec"
import { Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { expect } from "vitest"
import { z } from "zod"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { RecordedRequest, ScriptStep } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import type { Claim } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

export const relationships: SubagentRelationship[] = [
  { agent: "researcher", initUserMessageProperty: "topic", initAgentNameProperty: "label" },
  { agent: "notes", as: "work_notes", maxInstances: 1, description: "Work notebook" },
  { agent: "notes", as: "home_notes" },
  { agent: "asker" },
  { agent: "watcher", hidden: true },
  { agent: "helper", optional: "HELPER_ON" },
]
type ModelScript = { responses: readonly ScriptStep[] }
export function treeSetup(
  script: { byModel?: Readonly<Record<string, ModelScript>> } = {},
  options: Partial<ExtendedSetup> = {}
) {
  const provider = (name: string) =>
    new ScriptedProvider(script.byModel?.[name]?.responses ?? [{ text: `${name} reply` }])
  const providers = {
    lead: provider("lead"),
    researcher: provider("researcher"),
    notes: provider("notes"),
    phase_worker: provider("phase_worker"),
    asker: provider("asker"),
    watcher: provider("watcher"),
    helper: provider("helper"),
  }
  const names = ["researcher", "notes", "asker", "watcher", "helper"] as const
  const setup: ExtendedSetup = {
    provider: providers.lead,
    model: { model: "lead" },
    side: { subagents: relationships },
    models: [...names, "phase_worker" as const].map((name) =>
      defineModel({ name, model: name, provider: providers[name].factory })
    ),
    prompts: names.map((name) =>
      definePrompt({
        name,
        toolDescription: name,
        model: name,
        prompt: "Answer the question.",
        tools: Object.keys(options.tools ?? {}),
        ...(name === "researcher"
          ? { requiredSchema: z.object({ topic: z.string(), label: z.string().optional() }) }
          : {}),
      })
    ),
    agents: names.map((name) =>
      defineAgent({
        name,
        title: `${name} title`,
        toolDescription: `${name} description`,
        sideA: { prompt: name, stopOnResponse: true },
        sideB: { human: true },
      })
    ),
    ...options,
  }
  return { setup, providers, layer: makeLayer(setup) }
}

// Server rule 23: a test's tree whose RunStore records, for each claim, the retries its tree's root stored when the claim
// committed. Each send of a test sets its own retries, so the record names the send whose settings the claim reports
// with.
export const selecting = (setup: ExtendedSetup, seen: (readonly [string, unknown])[]) => {
  const spy = (thread: string, claim: Claim): Claim => ({
    ...claim,
    selected: (root) => {
      seen.push([thread, root.settings === null ? undefined : JSON.parse(root.settings).retries])
      claim.selected?.(root)
    },
  })
  const stores = Layer.effect(
    RunStore,
    RunStore.use((store) =>
      Effect.succeed({
        ...store,
        claimStart: (thread: string, claim: Claim) => store.claimStart(thread, spy(thread, claim)),
        claim: (thread: string, claim: Claim, after?: Parameters<typeof store.claim>[2]) =>
          store.claim(thread, spy(thread, claim), after),
        admit: <E = never>(...[thread, admission, claim, ...rest]: Parameters<typeof store.admit<E>>) =>
          store.admit<E>(thread, admission, claim && spy(thread, claim), ...rest),
      })
    )
  ).pipe(Layer.provideMerge(inMemory))
  return makeLayer(setup, { stores })
}

export const claimsOf = (seen: readonly (readonly [string, unknown])[], thread: string) =>
  seen.filter(([claimed]) => claimed === thread)

export const toolCall = (name: string, args: Record<string, unknown> = {}) => ({ name, arguments: args })
export const createCall = (agent = "researcher", name = "r1", args: Record<string, unknown> = { topic: "tides" }) =>
  toolCall("subagent_create", { agent, name, arguments: args })
export const results = (id: string) =>
  Effect.map(storedMessages(id), (r) => r.messages.filter((m) => m.role === "tool"))
export const invoke = (id: string, tool: string, args: Record<string, unknown> = {}) =>
  Effect.flatMap(stateAtRest(id), (state) => Effect.promise(() => state.invokeTool(tool, args)))
export const createChild = (
  id: string,
  agent = "researcher",
  name = "r1",
  args: Record<string, unknown> = { topic: "tides" }
) =>
  Effect.gen(function* createChild() {
    const result = yield* invoke(id, "subagent_create", { agent, name, arguments: args })
    expect(result, result.error).toMatchObject({ status: "success" })
    const value = JSON.parse(result.result ?? "null")
    expect(value).toEqual({ reference: expect.any(String), relationship: agent, status: "running" })
    return String(value.reference)
  })
export const registry = (id: string) =>
  Effect.gen(function* registry() {
    const result = yield* invoke(id, "subagents")
    expect(result, result.error).toMatchObject({ status: "success" })
    return JSON.parse(result.result ?? "null")
  })
export const childHandle = async (state: ThreadState, id: string) => {
  const handle = await state.getChildThread(id)
  if (!handle) {
    throw new Error(`No handle for child ${id}`)
  }
  return handle
}
export const settled = (id: string) => ThreadSupervisor.use((s) => s.settled(id))
export const row = (id: string) =>
  SqlClient.use((sql) => Effect.map(sql`SELECT * FROM threads WHERE id=${id}`, (rows) => rows[0]))

// Set up a committed registry row for tests that control the very first take or poll themselves.
export const seedChild = (parentId: string, agent = "asker") =>
  Effect.gen(function* seedChild() {
    const threads = yield* ThreadStore
    const sql = yield* SqlClient
    return yield* threads.transaction(
      Effect.gen(function* seedChild() {
        const child = yield* threads.createThread({ agentId: agent, parentId })
        yield* sql`UPDATE threads SET creation_arguments='{}' WHERE id=${child.id}`
        yield* sql`INSERT INTO subagents(reference,side,relationship,agent,description,blocking,thread_name,parent_communication) VALUES(${child.id},'a',${agent},${agent},'Ask a question',0,${agent},'implicit')`
        return child
      })
    )
  })

// Fix round 1, item 1: a send that installs a printing set on root's tree, to a new watcher child whose model call waits
// until body ends, so the tree has live work in this process while body runs. The setup's watcher model answers with
// reply.
export const heldSend = () => {
  const entered = gate()
  const leave = gate()
  return {
    reply: async () => {
      entered.release()
      await leave.opened
      return { text: "held reply" }
    },
    during: <A, E, R>(root: string, secrets: Set<string>, body: Effect.Effect<A, E, R>) =>
      Effect.gen(function* during() {
        const holder = (yield* seedChild(root, "watcher")).id
        yield* SqlClient.use((sql) => sql`UPDATE threads SET initialized_at=1 WHERE id=${holder}`)
        const sending = yield* Effect.forkChild(
          ThreadSupervisor.use((supervisor) => supervisor.send(holder, "hold the tree", { secrets }))
        )
        yield* Effect.promise(() => entered.opened)
        const result = yield* Effect.ensuring(body, Effect.sync(leave.release))
        yield* Fiber.join(sending)
        return result
      }),
  }
}

// Fix round 1, item 12: a model that rejects every request whose last message is marker with a retryable error and no
// delay, so the run that takes marker makes its retries plus one requests. The default is two retries, so a test that
// stores another number sees whether the run used it. Every other request gets a plain reply.
export const rejecting = (marker: string) => {
  let count = 0
  const step = (request: RecordedRequest): ScriptStep => {
    if (request.messages.at(-1)?.content !== marker) {
      return { text: "plain reply" }
    }
    count++
    return { reject: new ProviderError("busy", "rate_limit", 429, 0) }
  }
  return { responses: Array.from({ length: 40 }, () => step), requests: () => count }
}
