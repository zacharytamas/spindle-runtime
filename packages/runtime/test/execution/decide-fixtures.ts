import { defineTool } from "@standardagents/spec"
import type {
  DecideOptions,
  DecisionProviderFactory,
  DecisionQuestion,
  DecisionQuestions,
  DecisionRequest,
  DecisionResult,
  ThreadState,
  ToolDefinition,
  ToolResult,
} from "@standardagents/spec"
import { Effect } from "effect"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { reached } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

export const resting = Effect.flatMap(createThread("assistant"), ({ id }) => stateAtRest(id))
export const decisionLayer = makeLayer({ provider: new ScriptedProvider([]) })

// oxlint-disable-next-line spindle/consistent-type-definitions -- DecisionRequest needs Questions to satisfy DecisionQuestions, a Record<string, DecisionQuestion>, which takes an implicit index signature an interface lacks.
type Questions = {
  route: Extract<DecisionQuestion, { type: "choice" }>
  grade: Extract<DecisionQuestion, { type: "score" }>
  ready: Extract<DecisionQuestion, { type: "boolean" }>
}

export const requestFor = (note = "public"): DecisionRequest<Questions> => ({
  model: "fixture-model",
  context: { facts: [null, true, 3, { label: note }] },
  questions: {
    route: {
      type: "choice",
      instructions: { compare: [note, 1] },
      options: { left: null, middle: { detail: [note] }, right: ["open"] },
    },
    grade: {
      type: "score",
      instructions: ["grade", { given: note }],
      levels: [{ rubric: [note] }, "good"],
    },
    ready: {
      type: "boolean",
      instructions: { ask: [note] },
      criteria: { true: ["yes", { when: note }], false: { unless: [note] } },
    },
  },
})

export const optionsFor = (provider: DecisionProviderFactory): DecideOptions<Questions> => ({
  ...requestFor(),
  provider,
})

export const answer = (): DecisionResult<Questions> => ({
  model: "fixture-model-v2",
  answers: {
    route: {
      type: "choice",
      choice: "middle",
      probabilities: { left: 0.23, middle: 0.76, right: 0 },
      confidence: 0.81,
    },
    grade: {
      type: "score",
      score: 0.375,
      probabilities: { "0": 0.625, "1": 0.375 },
      legend: { "0": { rubric: ["public"] }, "1": "good" },
      confidence: 0.91,
    },
    ready: { type: "boolean", probability: 0.49 },
  },
  usage: { promptTokens: 6, completionTokens: 3, totalTokens: 9, provider: "fixture", cost: 0.001 },
  metadata: { precision: { digits: 2 } },
})

// Fix round 3, F8: a provider adapter that prepares the request it was given, the runtime's own object, before it
// answers with what prepare returns, as a real adapter may.
export const adapter =
  (prepare: (request: DecisionRequest) => unknown): DecisionProviderFactory =>
  () => ({
    name: "fixture-adapter",
    specificationVersion: "1",
    kind: "decision",
    decide: async <const Q extends DecisionQuestions>(request: DecisionRequest<Q>) =>
      prepare(request) as DecisionResult<Q>,
  })

// Keep the tool callback open while the test operates its actual flow handle.
export const heldFlow = (): {
  tool: ToolDefinition
  open: (root: ThreadState) => Promise<{ state: ThreadState; done: Promise<ToolResult>; release: () => void }>
} => {
  const entered = gate()
  const finish = gate()
  let state: ThreadState | undefined
  const tool = defineTool({
    description: "Hold the flow open",
    execute: async (active: ThreadState) => {
      state = active
      entered.release()
      await finish.opened
      return ok("released")
    },
  })
  const open = async (root: ThreadState) => {
    const done = root.invokeTool("hold", {})
    await reached(entered, done, "live tool handle")
    if (!state?.execution) {
      throw new Error("The holding tool did not supply an active flow")
    }
    return { state, done, release: finish.release }
  }
  return { tool, open }
}
