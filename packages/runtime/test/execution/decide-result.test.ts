import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import { answer, decisionLayer, optionsFor, resting } from "#runtime/test/execution/decide-fixtures.ts"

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
})
