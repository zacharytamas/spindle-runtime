import {
  defineAgent,
  defineModel,
  definePrompt,
  type SubagentRelationship,
  type ThreadState,
} from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { expect } from "vitest"
import { z } from "zod"
import { ScriptedProvider, type ScriptStep } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { type ExtendedSetup, makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

export const relationships: SubagentRelationship[] = [
  { agent: "researcher", initUserMessageProperty: "topic", initAgentNameProperty: "label" },
  { agent: "notes", as: "work_notes", maxInstances: 1, description: "Work notebook" },
  { agent: "notes", as: "home_notes" },
  { agent: "asker" },
  { agent: "watcher", hidden: true },
  { agent: "helper", optional: "HELPER_ON" },
]
type ModelScript = { responses: ReadonlyArray<ScriptStep> }
export function treeSetup(
  script: { byModel?: Readonly<Record<string, ModelScript>> } = {},
  options: Partial<ExtendedSetup> = {},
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
      defineModel({ name, model: name, provider: providers[name].factory }),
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
      }),
    ),
    agents: names.map((name) =>
      defineAgent({
        name,
        title: `${name} title`,
        toolDescription: `${name} description`,
        sideA: { prompt: name, stopOnResponse: true },
        sideB: { human: true },
      }),
    ),
    ...options,
  }
  return { setup, providers, layer: makeLayer(setup) }
}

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
  args: Record<string, unknown> = { topic: "tides" },
) =>
  Effect.gen(function* () {
    const result = yield* invoke(id, "subagent_create", { agent, name, arguments: args })
    expect(result, result.error).toMatchObject({ status: "success" })
    const value = JSON.parse(result.result ?? "null")
    expect(value).toEqual({ reference: expect.any(String), relationship: agent, status: "running" })
    return String(value.reference)
  })
export const registry = (id: string) =>
  Effect.gen(function* () {
    const result = yield* invoke(id, "subagents")
    expect(result, result.error).toMatchObject({ status: "success" })
    return JSON.parse(result.result ?? "null")
  })
export const childHandle = async (state: ThreadState, id: string) => {
  const handle = await state.getChildThread(id)
  if (!handle) throw new Error(`No handle for child ${id}`)
  return handle
}
export const settled = (id: string) => ThreadSupervisor.use((s) => s.settled(id))
export const row = (id: string) =>
  SqlClient.use((sql) => Effect.map(sql`SELECT * FROM threads WHERE id=${id}`, (rows) => rows[0]))

// Set up a committed registry row for tests that control the very first take or poll themselves.
export const seedChild = (parentId: string, agent = "asker") =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const sql = yield* SqlClient
    return yield* threads.transaction(
      Effect.gen(function* () {
        const child = yield* threads.createThread({ agentId: agent, parentId })
        yield* sql`UPDATE threads SET creation_arguments='{}' WHERE id=${child.id}`
        yield* sql`INSERT INTO subagents(reference,side,relationship,agent,description,blocking,thread_name,parent_communication) VALUES(${child.id},'a',${agent},${agent},'Ask a question',0,${agent},'implicit')`
        return child
      }),
    )
  })
