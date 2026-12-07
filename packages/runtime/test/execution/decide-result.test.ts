import { describe, expect, it } from "@effect/vitest"
import type { DecisionResult } from "@standardagents/spec"
import { Effect } from "effect"
import { type DecisionStep, ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import { attempt } from "#conformance/scenarios/harness.ts"
import { answer, decisionLayer, optionsFor, resting } from "#runtime/test/execution/decide-fixtures.ts"

// Fix round 1, F8: a provider is in-process code, so it can return any shape. Each of these misanswers the request.
const raw =
  (value: unknown): DecisionStep =>
  () =>
    value as DecisionResult
function malformedResults(): Record<string, DecisionStep> {
  const result = answer()
  const { route, grade, ready } = result.answers
  const answers = (given: Record<string, unknown>) => raw({ ...result, answers: given })
  return {
    "empty object": raw({}),
    "no usage": raw({ model: result.model, answers: result.answers }),
    "no answers": answers({}),
    "missing answer": answers({ route, grade }),
    "extra answer": answers({ route, grade, ready, other: ready }),
    "wrong kind": answers({ route, grade, ready: route }),
    "P(true) above 1": answers({ route, grade, ready: { type: "boolean", probability: 1.5 } }),
    "negative probability": answers({ route: { ...route, probabilities: { left: -0.1, middle: 1 } }, grade, ready }),
    "confidence above 1": answers({ route, grade: { ...grade, confidence: 1.01 }, ready }),
    "choice outside the options": answers({ route: { ...route, choice: "elsewhere" }, grade, ready }),
    "score above the top level": answers({ route, grade: { ...grade, score: 1.5 }, ready }),
  }
}

// Fix round 2, F8: the recheck's results that fulfilled the typed API with missing or non-numeric counts, or with maps
// that describe no choice or level of the question, and a legend description that is not decision context.
function offSchemaResults(): Record<string, DecisionStep> {
  const result = answer()
  const { route, grade, ready } = result.answers
  const answers = (given: Record<string, unknown>) => raw({ ...result, answers: given })
  return {
    "empty usage": raw({ ...result, usage: {} }),
    "string token count": raw({ ...result, usage: { ...result.usage, totalTokens: "9" } }),
    "string cost": raw({ ...result, usage: { ...result.usage, cost: "0.001" } }),
    "probability key outside the options": answers({
      route: { ...route, probabilities: { unknown: 1 } },
      grade,
      ready,
    }),
    "probability key outside the levels": answers({ route, grade: { ...grade, probabilities: { "2": 1 } }, ready }),
    "legend index outside the levels": answers({
      route,
      grade: { ...grade, legend: { "0": "low", "200": "x" } },
      ready,
    }),
    "legend description not context": answers({ route, grade: { ...grade, legend: { "0": 5 } }, ready }),
  }
}

describe("decision result", () => {
  it.effect(
    "returns complete distributions, non-unit totals, score legends, fractional scores and P(true) unchanged",
    () =>
      Effect.gen(function* () {
        const state = yield* resting
        const provider = new ScriptedDecisionProvider([answer()])
        yield* Effect.promise(() => expect(state.decide(optionsFor(provider.factory))).resolves.toStrictEqual(answer()))
      }).pipe(Effect.provide(decisionLayer)),
  )

  it.effect("refuses a result that misanswers the request or leaves [0, 1], with a typed error", () =>
    Effect.gen(function* () {
      const state = yield* resting
      const cases = malformedResults()
      const outcomes = yield* Effect.promise(async () => {
        const seen: Record<string, string> = {}
        for (const [name, step] of Object.entries(cases))
          seen[name] = await attempt(() => state.decide(optionsFor(new ScriptedDecisionProvider([step]).factory)))
        return seen
      })
      expect(outcomes).toEqual(Object.fromEntries(Object.keys(cases).map((name) => [name, "DecisionFailed"])))
    }).pipe(Effect.provide(decisionLayer)),
  )

  it.effect(
    "refuses counts that are not numbers and keys outside the question, and returns a partial map as given",
    () =>
      Effect.gen(function* () {
        const state = yield* resting
        const cases = offSchemaResults()
        const base = answer()
        const partial = {
          ...base,
          answers: { ...base.answers, route: { ...base.answers.route, probabilities: { middle: 1 } } },
        }
        const outcomes = yield* Effect.promise(async () => {
          const seen: Record<string, unknown> = {}
          for (const [name, step] of Object.entries(cases))
            seen[name] = await attempt(() => state.decide(optionsFor(new ScriptedDecisionProvider([step]).factory)))
          seen.partial = await state.decide(optionsFor(new ScriptedDecisionProvider([partial]).factory))
          return seen
        })
        expect(outcomes).toEqual({
          ...Object.fromEntries(Object.keys(cases).map((name) => [name, "DecisionFailed"])),
          partial,
        })
        expect(outcomes.partial).toBe(partial)
      }).pipe(Effect.provide(decisionLayer)),
  )
})
