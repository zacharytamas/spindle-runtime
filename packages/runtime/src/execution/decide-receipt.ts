import type {
  DecisionBooleanAnswer,
  DecisionChoiceAnswer,
  DecisionContext,
  DecisionJson,
  DecisionQuestion,
  DecisionQuestions,
  DecisionResult,
  DecisionScoreAnswer,
  ProviderUsage,
} from "@standardagents/spec"
import { Predicate, Result, Schema } from "effect"
import { everyIndex, someIndex } from "#runtime/untrusted.ts"

// M4-5 fix rounds 2 and 3, findings F4 and F8: what the receipt screen checks in a provider's result before the caller
// sees it.

// Fix round 3, F4 and F8: an object's own data, or undefined unless it is a plain object or array. A plain object's are
// its enumerable data properties keyed by strings, and an array's are its indices, with no hole and nothing else.
const dataOf = (item: object): readonly (readonly [string, unknown])[] | undefined => {
  const proto: unknown = Object.getPrototypeOf(item)
  const array = Array.isArray(item) && proto === Array.prototype
  if (!array && proto !== Object.prototype && proto !== null) {
    return undefined
  }
  const entries: (readonly [string, unknown])[] = []
  for (const key of Reflect.ownKeys(item)) {
    if (array && key === "length") {
      continue
    }
    const field = Reflect.getOwnPropertyDescriptor(item, key)
    if (typeof key !== "string" || !field?.enumerable || !("value" in field)) {
      return undefined
    }
    entries.push([key, field.value])
  }
  const indexed = everyIndex(entries, ([key], index) => key === String(index))
  return !Array.isArray(item) || (indexed && entries.length === item.length) ? entries : undefined
}

// Follow-up M4-18: 64, the most objects and arrays a result may nest, itself included. A decision's answers sit two or
// three levels down, and the copy, the screen and the decode overflow the stack only past a thousand levels on Node and
// several thousand on Bun.
export const PLAIN_DEPTH = 64

// Fix round 3, F4 and F8: a copy of a result made only of plain JSON data, or undefined. Each object and array is reached
// once, by one path. A Map, a Date, a class instance, an accessor, a symbol, undefined, a number that is not finite, a
// property on an array, a shared or cyclic reference, and nesting past PLAIN_DEPTH are not plain JSON data. The copy is
// what is screened, decoded and returned, so nothing the provider holds can change it afterwards, and its depth bounds
// theirs.
export const plainJson = (value: unknown): unknown => {
  const seen = new Set<object>()
  const copy = (item: unknown, depth: number): unknown => {
    if (item === null || typeof item === "string" || typeof item === "boolean") {
      return item
    }
    if (typeof item === "number") {
      return Number.isFinite(item) ? item : undefined
    }
    if (typeof item !== "object" || depth === PLAIN_DEPTH || seen.has(item)) {
      return undefined
    }
    seen.add(item)
    const members = dataOf(item)?.map(([key, member]) => [key, copy(member, depth + 1)] as const)
    if (members === undefined || someIndex(members, ([, member]) => member === undefined)) {
      return undefined
    }
    return Array.isArray(item) ? members.map(([, member]) => member) : Object.fromEntries(members)
  }
  return copy(value, 0)
}

// F4: what one position of a result may hold that equals a short classified value, because the caller's request
// supplied it or the spec names it. value is the strings it may be, and fields maps each key it may have to the position
// of that member. Any other key, and everything under it, echoes nothing.
interface Echo {
  readonly value?: ReadonlySet<string>
  readonly fields?: ReadonlyMap<string, Echo>
}
const NONE: Echo = {}
const echoing = (entries: readonly (readonly [string, Echo])[]): Echo => ({ fields: new Map(entries) })
const named = (names: readonly string[]) => echoing(names.map((name) => [name, NONE] as const))

const indices = (count: number) => {
  const ids: string[] = []
  for (let index = 0; index < count; index++) {
    ids.push(String(index))
  }
  return ids
}

// The option keys a choice answers with, or the level indices a score does. The request is in-process code's.
const idsOf = (question: DecisionQuestion): readonly string[] | undefined => {
  if (question.type === "choice" && Predicate.isObject(question.options)) {
    return Object.keys(question.options)
  }
  if (question.type === "score" && Array.isArray(question.levels)) {
    return indices(question.levels.length)
  }
  return undefined
}

// Fix round 3, F4: an answer echoes its question's kind as its type, and only the fields of that kind echo more. A
// choice's choice is one of the option keys, and the keys of a choice's probabilities, or of a score's probabilities and
// legend, are the option keys or level indices. A field of another kind is an extension and echoes nothing.
const answerEcho = (question: DecisionQuestion): Echo => {
  if (!Predicate.isObject(question)) {
    return NONE
  }
  const ids = idsOf(question) ?? []
  const type = ["type", { value: new Set([question.type]) }] as const
  switch (question.type) {
    case "choice": {
      return echoing([type, ["choice", { value: new Set(ids) }], ["probabilities", named(ids)], ["confidence", NONE]])
    }
    case "score": {
      return echoing([
        type,
        ["score", NONE],
        ["probabilities", named(ids)],
        ["legend", named(ids)],
        ["confidence", NONE],
      ])
    }
    case "boolean": {
      return echoing([type, ["probability", NONE]])
    }
    default: {
      return NONE
    }
  }
}

const USAGE = ["promptTokens", "completionTokens", "totalTokens", "reasoningTokens", "cachedTokens", "cost", "provider"]
const usageEcho = echoing([
  ...USAGE.map((name) => [name, NONE] as const),
  ["pricing", named(["inputPerMillion", "cachedInputPerMillion", "outputPerMillion"])],
])

// F4: the one place a result may echo what the caller supplied: each answer's id, and inside the answer to that question
// its kind, its option keys and its level indices. Nothing else is exempt, metadata and the model included.
const echoesOf = (questions: DecisionQuestions): Echo =>
  echoing([
    ["model", NONE],
    ["answers", echoing(Object.entries(questions).map(([id, question]) => [id, answerEcho(question)] as const))],
    ["usage", usageEcho],
    ["metadata", NONE],
  ])

// F8: the spec's result types as schemas. specOf fails to compile for a schema whose decoded type is not the spec's.
const specOf =
  <T>() =>
  <S extends Schema.Top & { readonly Type: T }>(schema: S) =>
    schema
const Unit = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
const optional = Schema.optionalKey
// A result, its usage and each answer may carry fields the spec does not name, as before. Only the answers map and the
// keyed maps below refuse a key they do not declare.
const open = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)])

const Usage = specOf<ProviderUsage>()(
  open({
    promptTokens: Schema.Finite,
    completionTokens: Schema.Finite,
    totalTokens: Schema.Finite,
    reasoningTokens: optional(Schema.Finite),
    cachedTokens: optional(Schema.Finite),
    cost: optional(Schema.Finite),
    provider: optional(Schema.String),
    pricing: optional(
      open({
        inputPerMillion: optional(Schema.Finite),
        cachedInputPerMillion: optional(Schema.Finite),
        outputPerMillion: optional(Schema.Finite),
      }),
    ),
  }),
)

const Json: Schema.Codec<DecisionJson> = Schema.Union([
  Schema.Null,
  Schema.Boolean,
  Schema.Finite,
  Schema.String,
  Schema.mutable(Schema.Array(Schema.suspend(() => Json))),
  Schema.Record(
    Schema.String,
    Schema.suspend(() => Json),
  ),
])
const Context = specOf<DecisionContext>()(
  Schema.Union([Schema.String, Schema.mutable(Schema.Array(Json)), Schema.Record(Schema.String, Json)]),
)

// A map keyed by the question's own option keys or level indices. Any of them may be absent, since a provider owns
// whether its distribution is complete, and any other key is refused as an excess property.
const keyedBy = <S extends Schema.Top>(ids: readonly string[], value: S) =>
  Schema.Record(Schema.String.check(Schema.makeFilter((key: string) => ids.includes(key))), value)

const booleanAnswer = specOf<DecisionBooleanAnswer>()(open({ type: Schema.Literal("boolean"), probability: Unit }))
const choiceAnswer = (ids: readonly string[]) =>
  specOf<DecisionChoiceAnswer>()(
    open({
      type: Schema.Literal("choice"),
      choice: Schema.Literals(ids),
      probabilities: keyedBy(ids, Unit),
      confidence: optional(Unit),
    }),
  )
// A score weighs the zero-based level indices, so it lies between 0 and the top index.
const scoreAnswer = (ids: readonly string[]) =>
  specOf<DecisionScoreAnswer>()(
    open({
      type: Schema.Literal("score"),
      score: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: ids.length - 1 })),
      probabilities: keyedBy(ids, Unit),
      legend: keyedBy(ids, Context),
      confidence: optional(Unit),
    }),
  )
type AnswerSchema =
  | typeof booleanAnswer
  | ReturnType<typeof choiceAnswer>
  | ReturnType<typeof scoreAnswer>
  | typeof Schema.Never

const answerSchema = (question: DecisionQuestion): AnswerSchema => {
  if (!Predicate.isObject(question)) {
    return Schema.Never
  }
  if (question.type === "boolean") {
    return booleanAnswer
  }
  const ids = idsOf(question)
  if (ids === undefined || ids.length === 0) {
    return Schema.Never
  }
  return question.type === "choice" ? choiceAnswer(ids) : scoreAnswer(ids)
}

// F8: the one schema a result decodes against, derived from the spec's types and the request's questions. Every question
// is answered with its kind and no other is, token counts are numbers, keys come from the question's options or levels,
// a score lies within its levels, and every probability and confidence lies in [0, 1].
const resultSchema = (questions: DecisionQuestions) => {
  // Own entries only: an assignment loop would hand a question named `__proto__` to the prototype setter.
  const answers: Record<string, AnswerSchema> = Object.fromEntries(
    Object.entries(questions).map(([id, question]) => [id, answerSchema(question)]),
  )
  return specOf<DecisionResult>()(
    open({
      model: Schema.String,
      answers: Schema.Struct(answers),
      usage: Usage,
      metadata: optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  )
}

// Fix round 3, F8: what a receipt is held to, built from the screened request before the provider is entered. It keeps
// no reference to the request, so nothing the provider does to its own request changes it.
export const expectedOf = (questions: DecisionQuestions) => ({
  echo: echoesOf(questions),
  schema: resultSchema(questions),
  ids: Object.keys(questions),
})
type Expected = ReturnType<typeof expectedOf>

// F4: true when a string or key of a plain result is classified. Only the echo its position allows is exempt from the
// exact match, and nothing is exempt from an eligible substring.
export const screen = (
  plain: unknown,
  classified: (text: string, echoed?: Pick<ReadonlySet<string>, "has">) => boolean,
  { echo }: Expected,
): boolean => {
  const visit = (item: unknown, at?: Echo): boolean => {
    if (typeof item === "string") {
      return classified(item, at?.value)
    }
    if (Array.isArray(item)) {
      return someIndex(item, (member) => visit(member))
    }
    return (
      Predicate.isObject(item) &&
      someIndex(
        Object.entries(item),
        ([key, member]) => classified(key, at?.fields) || visit(member, at?.fields?.get(key)),
      )
    )
  }
  return visit(plain, echo)
}

// F8: decoding validates only. The caller gets the plain copy it checked.
// Final check: a struct with no fields accepts any object, so the answers' own keys must be exactly the questions asked,
// the empty set included.
const answersExactly = (plain: unknown, ids: readonly string[]) => {
  const answers = Predicate.isObject(plain) ? Reflect.get(plain, "answers") : undefined
  if (!Predicate.isObject(answers)) {
    return false
  }
  const keys = Object.keys(answers)
  return keys.length === ids.length && everyIndex(keys, (key) => ids.includes(key))
}

export const answersRequest = <Q extends DecisionQuestions>(
  plain: unknown,
  { schema, ids }: Expected,
): plain is DecisionResult<Q> =>
  answersExactly(plain, ids) &&
  Result.isSuccess(Schema.decodeUnknownResult(schema, { onExcessProperty: "error" })(plain))
