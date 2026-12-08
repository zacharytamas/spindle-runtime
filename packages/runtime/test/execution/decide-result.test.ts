import { describe, expect, it } from "@effect/vitest"
import type { DecisionResult } from "@standardagents/spec"
import { Effect } from "effect"
import { type DecisionStep, ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import { attempt } from "#conformance/scenarios/harness.ts"
import { adapter, answer, decisionLayer, optionsFor, resting } from "#runtime/test/execution/decide-fixtures.ts"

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

  it.effect("refuses token counts that are not numbers and map keys outside the question, with a typed error", () =>
    Effect.gen(function* () {
      const state = yield* resting
      const cases = offSchemaResults()
      const outcomes = yield* Effect.promise(async () => {
        const seen: Record<string, unknown> = {}
        for (const [name, step] of Object.entries(cases))
          seen[name] = await attempt(() => state.decide(optionsFor(new ScriptedDecisionProvider([step]).factory)))
        return seen
      })
      expect(outcomes).toEqual(Object.fromEntries(Object.keys(cases).map((name) => [name, "DecisionFailed"])))
    }).pipe(Effect.provide(decisionLayer)),
  )

  // Decoding validates only. A map that omits a key, and a field the spec does not name on the result, its usage or
  // an answer, come back. Fix round 3: the caller gets the screened plain copy, equal to the provider's result.
  it.effect("returns a partial distribution and fields the spec does not name, equal to the provider's result", () =>
    Effect.gen(function* () {
      const state = yield* resting
      const base = answer()
      const { route, ready } = base.answers
      const given = [
        { ...base, answers: { ...base.answers, route: { ...route, probabilities: { middle: 1 } } } },
        { ...base, raw: { id: "fixture" }, usage: { ...base.usage, inputTokens: 6 } },
        { ...base, answers: { ...base.answers, ready: { ...ready, rationale: "public" } } },
      ]
      const returned = yield* Effect.promise(() =>
        Promise.all(given.map((result) => state.decide(optionsFor(new ScriptedDecisionProvider([result]).factory)))),
      )
      expect(returned).toEqual(given)
    }).pipe(Effect.provide(decisionLayer)),
  )

  // Fix round 3, F8: an adapter that adds a question of its own, or uses up its levels, while it prepares its request
  // changes nothing the result is held to. Only the questions the caller asked are answered.
  it.effect("holds a result to the questions the caller asked, whatever the provider does to its own request", () =>
    Effect.gen(function* () {
      const state = yield* resting
      const added = adapter((request) => {
        Object.assign(request.questions, { sure: { type: "boolean", instructions: "internal" } })
        const result = answer()
        return { ...result, answers: { ...result.answers, sure: { type: "boolean", probability: 0.9 } } }
      })
      const consumed = adapter((request) => {
        const { grade } = request.questions
        if (grade?.type === "score") grade.levels.splice(0)
        return answer()
      })
      const outcomes = yield* Effect.promise(async () => ({
        added: await attempt(() => state.decide(optionsFor(added))),
        consumed: await state.decide(optionsFor(consumed)).catch((error: unknown) => error),
      }))
      expect(outcomes).toEqual({ added: "DecisionFailed", consumed: answer() })
    }).pipe(Effect.provide(decisionLayer)),
  )
})
