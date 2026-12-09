import type {
  DecisionProviderFactory,
  DecisionQuestions,
  DecisionRequest,
  DecisionResult,
  ProviderFactoryConfig,
} from "@standardagents/spec"

export interface RecordedDecision {
  readonly config: ProviderFactoryConfig
  readonly request: DecisionRequest
}

export type DecisionStep = DecisionResult | ((call: RecordedDecision) => DecisionResult | Promise<DecisionResult>)

export class ScriptedDecisionProvider {
  readonly requests: RecordedDecision[] = []
  private readonly steps: DecisionStep[]

  constructor(steps: readonly DecisionStep[]) {
    this.steps = [...steps]
  }

  readonly factory: DecisionProviderFactory = (config) => ({
    name: "scripted-decision",
    specificationVersion: "1",
    kind: "decision",
    decide: async <const Q extends DecisionQuestions>(request: DecisionRequest<Q>) => {
      const { signal, ...data } = request
      const recorded = { config: { ...config }, request: { ...structuredClone(data), ...(signal && { signal }) } }
      this.requests.push(recorded)
      const step = this.steps.shift()
      if (step === undefined) {
        throw new Error("The decision script has no step left")
      }
      const result = typeof step === "function" ? await step(recorded) : step
      // The script supplies the answer for this invocation's questions, including intentionally unsafe receipts.
      return result as DecisionResult<Q>
    },
  })
}
