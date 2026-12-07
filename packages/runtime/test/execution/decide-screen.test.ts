import { describe, expect, it } from "@effect/vitest"
import type { DecisionRequest, DecisionResult, ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { type DecisionStep, ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { answer, decisionLayer, optionsFor, requestFor, resting } from "#runtime/test/execution/decide-fixtures.ts"
import { classify, family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { childHandle, seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"

const marker = "fixture-classified-text"
const field = `prefix-${marker}`
const keyed = { [field]: "ordinary value" }

// Include non-enumerable Error text and nested causes in what the rejection discloses to the caller.
function refusal(error: unknown, value: string) {
  const visible = JSON.stringify(error, (_, item) =>
    item instanceof Error
      ? { ...item, name: item.name, message: item.message, stack: item.stack, cause: item.cause }
      : item,
  )
  return {
    tag: typeof error === "object" && error !== null && "_tag" in error ? error._tag : String(error),
    disclosesSecret: visible?.includes(value) === true,
  }
}

const refused = { tag: "SecretInValue", disclosesSecret: false }
const observed = (call: Promise<unknown>, value: string) =>
  call.then(
    () => "returned",
    (error: unknown) => refusal(error, value),
  )

function unsafeRequests(): Record<string, DecisionRequest> {
  const req = requestFor()
  const { route, ready, grade } = req.questions
  return {
    "question id": { ...req, questions: { [field]: ready } },
    "choice key": { ...req, questions: { route: { ...route, options: { [field]: null } } } },
    "nested context key": { ...req, context: { rows: [keyed] } },
    "nested instructions key": { ...req, questions: { ready: { ...ready, instructions: [keyed] } } },
    "nested option description key": { ...req, questions: { route: { ...route, options: { left: [keyed] } } } },
    "nested level key": { ...req, questions: { grade: { ...grade, levels: [keyed] } } },
    "nested criteria key": { ...req, questions: { ready: { ...ready, criteria: { false: [keyed] } } } },
    "colliding keys": { ...req, context: [{ [field]: 1, "prefix-[redacted]": 2 }] },
  }
}

describe("decision request", () => {
  it.effect("preserves structured context and every question field while redacting string values", () =>
    Effect.gen(function* () {
      const state = yield* resting
      const provider = new ScriptedDecisionProvider([answer()])
      yield* Effect.promise(() => classify(state, marker))
      const outcome = yield* Effect.promise(() =>
        observed(state.decide({ ...requestFor(`seen ${marker}`), provider: provider.factory }), marker),
      )
      const requests = provider.requests.map(({ request: { signal: _, ...request } }) => request)
      expect({ outcome, requests }).toEqual({ outcome: "returned", requests: [requestFor("seen [redacted]")] })
    }).pipe(Effect.provide(decisionLayer)),
  )

  it.effect("refuses secret identifiers and nested JSON keys including collisions before dispatch", () =>
    Effect.gen(function* () {
      const state = yield* resting
      yield* Effect.promise(() => classify(state, marker))
      for (const [name, request] of Object.entries(unsafeRequests())) {
        const provider = new ScriptedDecisionProvider([answer()])
        const result = yield* Effect.promise(() =>
          observed(state.decide({ ...request, provider: provider.factory }), marker),
        )
        expect.soft({ result, requests: provider.requests.length }, name).toEqual({ result: refused, requests: 0 })
      }
    }).pipe(Effect.provide(decisionLayer)),
  )
})

function unsafeReceipts(value: string): Record<string, DecisionStep> {
  const result = answer()
  const { grade, route } = result.answers
  const withAnswer = (answers: DecisionResult["answers"]) => ({ ...result, answers: { ...result.answers, ...answers } })
  return {
    "resolved model": { ...result, model: `model-${value}` },
    "answer id": withAnswer({ [value]: route }),
    "selected choice": withAnswer({ route: { ...route, choice: value } }),
    "choice distribution key": withAnswer({ route: { ...route, probabilities: { [value]: 0.5 } } }),
    "score distribution key": withAnswer({ grade: { ...grade, probabilities: { [value]: 0.5 } } }),
    "legend index": withAnswer({ grade: { ...grade, legend: { [value]: "low" } } }),
    "legend description": withAnswer({ grade: { ...grade, legend: { "0": { notes: [`saw ${value}`] } } } }),
    "nested legend key": withAnswer({ grade: { ...grade, legend: { "0": [{ [value]: "low" }] } } }),
    "usage provider": { ...result, usage: { ...result.usage, provider: value } },
    "metadata text": { ...result, metadata: { nested: [{ reason: `saw ${value}` }] } },
    "metadata key": { ...result, metadata: { nested: [{ [value]: false }] } },
    "provider error": () => {
      throw new Error(`decision failed with ${value}`)
    },
  }
}

async function checkReceipts(state: ThreadState, value: string) {
  for (const [name, step] of Object.entries(unsafeReceipts(value))) {
    const provider = new ScriptedDecisionProvider([step])
    const result = await observed(state.decide(optionsFor(provider.factory)), value)
    expect.soft({ result, requests: provider.requests.length }, name).toEqual({ result: refused, requests: 1 })
  }
}

describe("decision receipt", () => {
  it.effect("refuses classified result fields and provider errors on a local handle", () =>
    Effect.gen(function* () {
      const state = yield* resting
      yield* Effect.promise(() => classify(state, marker))
      yield* Effect.promise(() => checkReceipts(state, marker))
    }).pipe(Effect.provide(decisionLayer)),
  )

  it.effect("screens results and errors against both sides of a relayed handle", () =>
    Effect.gen(function* () {
      const root = yield* resting
      // The seeded child starts with no inherited rows. Each value is known on only one side.
      yield* Effect.promise(() => classify(root, marker))
      const { id } = yield* seedChild(root.threadId)
      const relay = yield* Effect.promise(() => childHandle(root, id))
      const child = yield* stateAtRest(id)
      const target = "fixture-target-only-value"
      yield* Effect.promise(async () => {
        await child.setEnv("TARGET_ONLY", target, { type: "secret" })
        await expect(root.env("TARGET_ONLY")).rejects.toThrow("has no value")
        await expect(child.env("WRITER_TOKEN")).rejects.toThrow("has no value")
        await checkReceipts(relay, marker)
        await checkReceipts(relay, target)

        const late = "fixture-classified-during-dispatch"
        const provider = new ScriptedDecisionProvider([
          async () => {
            await child.setEnv("LATE", late, { type: "secret" })
            return { ...answer(), metadata: { notes: [late] } }
          },
        ])
        const result = await observed(relay.decide(optionsFor(provider.factory)), late)
        expect({ result, requests: provider.requests.length }, "target classified during dispatch").toEqual({
          result: refused,
          requests: 1,
        })
      })
    }).pipe(Effect.provide(treeSetup().layer)),
  )

  // Fix round 1, F3: a relayed call screens with the full set of its crossing at each screen, so a value that another
  // handle classifies on the source thread is redacted going out and refused coming back.
  it.effect("screens a relayed call with the source thread's rows that another handle classified", () =>
    Effect.gen(function* () {
      const { own, ref } = yield* family
      const other = yield* stateAtRest(ref)
      const relay = yield* Effect.promise(() => own.getParentThread())
      expect.assert(relay)
      const before = "fixture-source-before-call"
      const during = "fixture-source-during-call"
      const provider = new ScriptedDecisionProvider([
        answer(),
        async () => {
          await other.setEnv("SOURCE_DURING", during, { type: "secret" })
          return { ...answer(), metadata: { notes: [during] } }
        },
      ])
      const outcomes = yield* Effect.promise(async () => {
        await other.setEnv("SOURCE_BEFORE", before, { type: "secret" })
        const sent = await observed(
          relay.decide({ ...requestFor(`seen ${before}`), provider: provider.factory }),
          before,
        )
        return { sent, returned: await observed(relay.decide(optionsFor(provider.factory)), during) }
      })
      expect({ outcomes, context: provider.requests[0]?.request.context }).toEqual({
        outcomes: { sent: "returned", returned: refused },
        context: requestFor("seen [redacted]").context,
      })
    }).pipe(Effect.provide(treeSetup().layer)),
  )
})
