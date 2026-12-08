import { describe, expect, it } from "@effect/vitest"
import type { DecisionRequest, DecisionResult, ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import type { DecisionStep } from "#conformance/ScriptedDecisionProvider.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import {
  adapter,
  answer,
  decisionLayer,
  optionsFor,
  requestFor,
  resting,
} from "#runtime/test/execution/decide-fixtures.ts"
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
      expect({ outcome, requests }).toStrictEqual({ outcome: "returned", requests: [requestFor("seen [redacted]")] })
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
    "answer id": withAnswer({ [value]: structuredClone(route) }),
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

// Fix round 1, F4: a whole string or key equal to a classified value is refused whatever its length.
const short = "fx-7chr"

function shortReceipts(): Record<string, DecisionStep> {
  const result = answer()
  return {
    "short field": { ...result, metadata: { label: short } },
    "short key": { ...result, metadata: { [short]: true } },
    "short usage provider": { ...result, usage: { ...result.usage, provider: short } },
  }
}

// Fix round 2, F4: a short value the request supplied is exempt only where the answer echoes it. Elsewhere, and in a
// provider's error, an exact match is refused.
function outOfPlace(): Record<string, DecisionStep> {
  const result = answer()
  return {
    "option key in metadata": { ...result, metadata: { note: "left" } },
    "answer kind in metadata": { ...result, metadata: { kind: "score" } },
    "option key as the provider's error": () => {
      throw new Error("left")
    },
  }
}

function outOfPlaceRefusals() {
  return Effect.gen(function* () {
    const state = yield* resting
    const seen = yield* Effect.promise(async () => {
      await state.setEnv("SHORT_SIDE", "left", { type: "secret" })
      await state.setEnv("SHORT_KIND", "score", { type: "secret" })
      const outcomes: Record<string, unknown> = {}
      for (const [name, step] of Object.entries(outOfPlace())) {
        const call = state.decide(optionsFor(new ScriptedDecisionProvider([step]).factory))
        outcomes[name] = await observed(call, "left")
      }
      outcomes.echoed = await state.decide(optionsFor(new ScriptedDecisionProvider([answer()]).factory))
      return outcomes
    })
    expect(seen).toStrictEqual({
      "option key in metadata": refused,
      "answer kind in metadata": refused,
      "option key as the provider's error": refused,
      echoed: answer(),
    })
  }).pipe(Effect.provide(decisionLayer))
}

// Fix round 3, F4 and F8: what a result holds that is not plain JSON data. Each held a classified value or a short
// option key that the round-2 walk either missed or read, and none can be returned as the caller would read it.
class ProviderTrace {
  readonly label: string
  constructor(label: string) {
    this.label = label
  }
}

class SealedTrace {
  readonly #note: string
  constructor(note: string) {
    this.#note = note
  }
  get note() {
    return this.#note
  }
}

function notJson(value: string): Record<string, unknown> {
  const result = answer()
  const { route, grade } = result.answers
  const meta = (metadata: unknown) => ({ ...result, metadata })
  const annotated = Object.assign([1], { note: `saw ${value}` })
  const cycle: Record<string, unknown> = { label: "public" }
  cycle.self = cycle
  const holed = [1]
  holed[2] = 3
  const withAnswer = (answers: object) => ({ ...result, answers: { ...result.answers, ...answers } })
  return {
    "map distribution": withAnswer({ route: { ...route, probabilities: new Map([["left", 1]]) } }),
    "set distribution": withAnswer({ route: { ...route, probabilities: new Set(["left"]) } }),
    "date legend": withAnswer({ grade: { ...grade, legend: new Date(0) } }),
    "distribution shared with metadata": { ...withAnswer({}), metadata: { distribution: route.probabilities } },
    "array property": meta({ list: annotated }),
    "map property": meta({ map: Object.assign(new Map(), { note: `saw ${value}` }) }),
    "date in metadata": meta({ at: new Date(0) }),
    "class field": meta({ trace: new ProviderTrace(`saw ${value}`) }),
    "private field": meta({ trace: new SealedTrace("public") }),
    error: meta({ error: new Error(`saw ${value}`) }),
    headers: meta({ headers: new Headers({ "x-trace": "public" }) }),
    url: meta({ url: new URL("https://public.invalid/") }),
    cycle: meta({ cycle }),
    accessor: meta(Object.defineProperty({}, "note", { enumerable: true, get: () => `saw ${value}` })),
    "hidden property": meta(Object.defineProperty({}, "note", { enumerable: false, value: `saw ${value}` })),
    "symbol key": meta({ [Symbol(value)]: true }),
    "symbol value": meta({ tag: Symbol("public") }),
    "undefined field": meta({ note: undefined }),
    "sparse array": meta({ list: holed }),
    "infinite number": meta({ ratio: Number.POSITIVE_INFINITY }),
    "not a number": meta({ ratio: Number.NaN }),
    bigint: meta({ count: 1n }),
    function: meta({ format: () => value }),
    "class result": Object.assign(new ProviderTrace("public"), result),
  }
}

function notJsonRefusals() {
  return Effect.gen(function* () {
    const state = yield* resting
    const cases = notJson(marker)
    const seen = yield* Effect.promise(async () => {
      await classify(state, marker)
      await state.setEnv("SHORT_SIDE", "middle", { type: "secret" })
      const outcomes: Record<string, unknown> = {}
      for (const [name, result] of Object.entries(cases)) {
        const step: DecisionStep = () => result as DecisionResult
        outcomes[name] = await state.decide(optionsFor(new ScriptedDecisionProvider([step]).factory)).then(
          () => "returned",
          (error: unknown) => ({ ...refusal(error, marker), message: error instanceof Error ? error.message : error }),
        )
      }
      return outcomes
    })
    const fixed = {
      tag: "DecisionFailed",
      disclosesSecret: false,
      message: "The decision provider returned a value that is not plain JSON data",
    }
    expect(seen).toStrictEqual(Object.fromEntries(Object.keys(cases).map((name) => [name, fixed])))
  }).pipe(Effect.provide(decisionLayer))
}

// Fix round 3, F4: an answer echoes only the fields of its own kind. A choice field on a score answer, or a legend on a
// choice answer, is an extension, so a short value there is refused even when it is one of the question's ids.
function otherKindFields() {
  return Effect.gen(function* () {
    const state = yield* resting
    const result = answer()
    const { route, grade } = result.answers
    const withAnswer = (answers: object) => ({ ...result, answers: { ...result.answers, ...answers } })
    const cases: Record<string, DecisionStep> = {
      "choice field on a score answer": withAnswer({ grade: { ...grade, choice: "0" } }),
      "legend on a choice answer": withAnswer({ route: { ...route, legend: { left: "public" } } }),
    }
    const seen = yield* Effect.promise(async () => {
      await state.setEnv("SHORT_SIDE", "left", { type: "secret" })
      await state.setEnv("SHORT_LEVEL", "0", { type: "secret" })
      const outcomes: Record<string, unknown> = {}
      for (const [name, step] of Object.entries(cases)) {
        outcomes[name] = await observed(state.decide(optionsFor(new ScriptedDecisionProvider([step]).factory)), "left")
      }
      outcomes.echoed = await state.decide(optionsFor(new ScriptedDecisionProvider([answer()]).factory))
      return outcomes
    })
    expect(seen).toStrictEqual({
      ...Object.fromEntries(Object.keys(cases).map((name) => [name, refused])),
      echoed: answer(),
    })
  }).pipe(Effect.provide(decisionLayer))
}

function bothSides() {
  return Effect.gen(function* () {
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
      expect({ result, requests: provider.requests.length }, "target classified during dispatch").toStrictEqual({
        result: refused,
        requests: 1,
      })
    })
  }).pipe(Effect.provide(treeSetup().layer))
}

function sourceRows() {
  return Effect.gen(function* () {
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
      const sent = await observed(relay.decide({ ...requestFor(`seen ${before}`), provider: provider.factory }), before)
      return { sent, returned: await observed(relay.decide(optionsFor(provider.factory)), during) }
    })
    expect({ outcomes, context: provider.requests[0]?.request.context }).toStrictEqual({
      outcomes: { sent: "returned", returned: refused },
      context: requestFor("seen [redacted]").context,
    })
  }).pipe(Effect.provide(treeSetup().layer))
}

// Fix round 3, F4: a short classified value comes back as the selected choice only when the caller supplied that exact
// option key. One the provider added to its own request is refused.
function suppliedEcho() {
  return Effect.gen(function* () {
    const state = yield* resting
    const base = answer()
    const clean = { ...base, metadata: { trace: { label: "public" }, note: `a ${short} b` } }
    const echoed = {
      ...base,
      answers: { ...base.answers, route: { ...base.answers.route, choice: short, probabilities: { [short]: 1 } } },
    }
    const added = adapter(({ questions }) => {
      const { route } = questions
      if (route?.type === "choice") {
        route.options[short] = null
      }
      return structuredClone(echoed)
    })
    const provider = new ScriptedDecisionProvider([clean, echoed])
    const request = requestFor()
    const route = { ...request.questions.route, options: { ...request.questions.route.options, [short]: null } }
    const results = yield* Effect.promise(async () => {
      await state.setEnv("SHORT_TOKEN", short, { type: "secret" })
      return {
        clean: await state.decide(optionsFor(provider.factory)),
        supplied: await state.decide({
          ...request,
          questions: { ...request.questions, route },
          provider: provider.factory,
        }),
        added: await observed(state.decide(optionsFor(added)), short),
      }
    })
    expect(results).toStrictEqual({ clean, supplied: echoed, added: refused })
  }).pipe(Effect.provide(decisionLayer))
}

describe("decision receipt", () => {
  it.effect("refuses a short supplied value outside its echo position", outOfPlaceRefusals)

  it.effect("refuses a result that is not plain JSON data with fixed text, whatever it holds", notJsonRefusals)

  it.effect("exempts a short value only in a field of its own answer's kind", otherKindFields)

  it.effect("refuses whole fields equal to a short classified value", () =>
    Effect.gen(function* () {
      const state = yield* resting
      yield* Effect.promise(async () => {
        await state.setEnv("SHORT_TOKEN", short, { type: "secret" })
        for (const [name, step] of Object.entries(shortReceipts())) {
          const provider = new ScriptedDecisionProvider([step])
          const result = await observed(state.decide(optionsFor(provider.factory)), short)
          expect.soft({ result, requests: provider.requests.length }, name).toEqual({ result: refused, requests: 1 })
        }
      })
    }).pipe(Effect.provide(decisionLayer)),
  )

  it.effect(
    "returns clean data, short text inside longer text and a short option key only as the caller supplied it",
    suppliedEcho,
  )

  it.effect("refuses classified result fields and provider errors on a local handle", () =>
    Effect.gen(function* () {
      const state = yield* resting
      yield* Effect.promise(() => classify(state, marker))
      yield* Effect.promise(() => checkReceipts(state, marker))
    }).pipe(Effect.provide(decisionLayer)),
  )

  it.effect("screens results and errors against both sides of a relayed handle", bothSides)

  // Fix round 1, F3: a relayed call screens with the full set of its crossing at each screen, so a value that another
  // handle classifies on the source thread is redacted going out and refused coming back.
  it.effect("screens a relayed call with the source thread's rows that another handle classified", sourceRows)
})
