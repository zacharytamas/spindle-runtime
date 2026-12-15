import { Effect, Result } from "effect"
import { staticCapabilityProblem } from "#runtime/execution/model-call.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import { isLoaded, modelChain, requiredToolsProblem, SetupError } from "#runtime/execution/turn.ts"
import type { PromptSideValue } from "#runtime/execution/turn.ts"

type Model = PromptSideValue["model"]

// Check candidates in execution order until one is viable. Keep the full chain for request-time fallback.
export const preflightModels = Effect.fnUntraced(function* <R>(
  turn: PromptSideValue,
  responseFormat: ExecutionOptions["responseFormat"],
  check: (model: Model) => Effect.Effect<unknown, SetupError, R>,
  initialFailures?: Map<Model, SetupError>,
) {
  const candidates = yield* modelChain(turn.model, (definition): definition is Model => isLoaded(definition, "model"))
  let refusal: SetupError | undefined
  for (const model of candidates) {
    const problem = staticCapabilityProblem(turn, model, responseFormat)
    refusal = problem === undefined ? requiredToolsProblem(turn, model) : new SetupError({ message: problem })
    if (refusal) {
      continue
    }
    const result = yield* Effect.result(check(model))
    if (Result.isSuccess(result)) {
      return candidates
    }
    refusal = result.failure
    initialFailures?.set(model, refusal)
  }
  // A running side can report purely static refusals at request time. A handoff must refuse before ownership changes.
  if (refusal && (initialFailures === undefined || initialFailures.size > 0)) {
    return yield* refusal
  }
  return candidates
})
