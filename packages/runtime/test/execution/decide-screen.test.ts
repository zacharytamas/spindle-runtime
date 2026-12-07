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

// Fix round 1, F4: what a caller could read or print of an ordinary object in metadata is screened, and a whole string
// or key equal to a classified value is refused whatever its length.
const short = "fx-7chr"
class ProviderTrace {
  readonly label: string
  constructor(label: string) {
    this.label = label
  }
}

function opaqueReceipts(value: string): Record<string, DecisionStep> {
  const result = answer()
  const meta = (metadata: Record<string, unknown>) => ({ ...result, metadata })
  return {
    "class field": meta({ trace: new ProviderTrace(`saw ${value}`) }),
    "nested error": meta({ error: new Error(`saw ${value}`) }),
    "error cause": meta({ error: new Error("public", { cause: new Error(`saw ${value}`) }) }),
    "map member": meta({ map: new Map([["label", `saw ${value}`]]) }),
    "map key": meta({ map: new Map([[value, 1]]) }),
    "set member": meta({ set: new Set([`saw ${value}`]) }),
    "url text": meta({ url: new URL(`https://public.invalid/${value}`) }),
    "short field": meta({ label: short }),
    "short key": meta({ [short]: true }),
    "short usage provider": { ...result, usage: { ...result.usage, provider: short } },
  }
}

// Fix round 2, F4: a short value the request supplied is exempt only where the answer echoes it. Elsewhere, and in a
// provider's error, an exact match is refused, and an object whose data the screen cannot read is refused too.
class SealedTrace {
  readonly #note: string
  constructor(note: string) {
    this.#note = note
  }
  get note() {
    return this.#note
  }
}

function outOfPlace(value: string): Record<string, DecisionStep> {
  const result = answer()
  return {
    "option key in metadata": { ...result, metadata: { note: "left" } },
    "answer kind in metadata": { ...result, metadata: { kind: "score" } },
    "option key as the provider's error": () => {
      throw new Error("left")
    },
    "header value": { ...result, metadata: { headers: new Headers({ "x-trace": `saw ${value}` }) } },
    "private field": { ...result, metadata: { trace: new SealedTrace(`saw ${value}`) } },
    "clean private field": { ...result, metadata: { trace: new SealedTrace("public") } },
  }
}

const outOfPlaceExpected = {
  "option key in metadata": refused,
  "answer kind in metadata": refused,
  "option key as the provider's error": refused,
  "header value": refused,
  "private field": { tag: "DecisionFailed", disclosesSecret: false },
  "clean private field": { tag: "DecisionFailed", disclosesSecret: false },
}

describe("decision receipt", () => {
  it.effect("refuses a short supplied value outside its echo position, unread headers and unreadable objects", () =>
    Effect.gen(function* () {
      const state = yield* resting
      const seen = yield* Effect.promise(async () => {
        await classify(state, marker)
        await state.setEnv("SHORT_SIDE", "left", { type: "secret" })
        await state.setEnv("SHORT_KIND", "score", { type: "secret" })
        const outcomes: Record<string, unknown> = {}
        for (const [name, step] of Object.entries(outOfPlace(marker))) {
          const call = state.decide(optionsFor(new ScriptedDecisionProvider([step]).factory))
          outcomes[name] = await observed(call, marker)
        }
        outcomes.echoed = await state.decide(optionsFor(new ScriptedDecisionProvider([answer()]).factory))
        return outcomes
      })
      expect(seen).toEqual({ ...outOfPlaceExpected, echoed: answer() })
    }).pipe(Effect.provide(decisionLayer)),
  )

  it.effect("refuses classified text in ordinary objects and whole fields equal to a short classified value", () =>
    Effect.gen(function* () {
      const state = yield* resting
      yield* Effect.promise(async () => {
        await classify(state, marker)
        await state.setEnv("SHORT_TOKEN", short, { type: "secret" })
        for (const [name, step] of Object.entries(opaqueReceipts(marker))) {
          const provider = new ScriptedDecisionProvider([step])
          const value = name.startsWith("short") ? short : marker
          const result = await observed(state.decide(optionsFor(provider.factory)), value)
          expect.soft({ result, requests: provider.requests.length }, name).toEqual({ result: refused, requests: 1 })
        }
      })
    }).pipe(Effect.provide(decisionLayer)),
  )

  it.effect("returns clean objects, short text inside longer text and a short identifier the caller supplied", () =>
    Effect.gen(function* () {
      const state = yield* resting
      const base = answer()
      const clean = { ...base, metadata: { trace: new ProviderTrace("public"), note: `a ${short} b` } }
      const echoed = {
        ...base,
        answers: { ...base.answers, route: { ...base.answers.route, choice: short, probabilities: { [short]: 1 } } },
      }
      const provider = new ScriptedDecisionProvider([clean, echoed])
      const request = requestFor()
      const route = { ...request.questions.route, options: { ...request.questions.route.options, [short]: null } }
      const results = yield* Effect.promise(async () => {
        await state.setEnv("SHORT_TOKEN", short, { type: "secret" })
        const first = await state.decide(optionsFor(provider.factory))
        return [
          first,
          await state.decide({ ...request, questions: { ...request.questions, route }, provider: provider.factory }),
        ]
      })
      expect(results[0]).toBe(clean)
      expect(results[1]).toBe(echoed)
    }).pipe(Effect.provide(decisionLayer)),
  )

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
