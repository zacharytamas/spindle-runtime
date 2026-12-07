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
import { someIndex } from "#runtime/untrusted.ts"

// M4-5 fix round 2, findings F4 and F8: what the receipt screen checks in a provider's result before the caller sees it.

// F4: what one position of a result may hold that equals a short classified value. The caller's request supplied it, or
// the spec names it, so it discloses nothing. keys are the keys an object there may have, value the string it may be,
// and at gives the position of a member.
interface Echo {
  readonly keys?: ReadonlySet<string>
  readonly value?: ReadonlySet<string>
  readonly at?: (key: string) => Echo | undefined
}

const ANSWER_FIELDS = {
  choice: ["type", "choice", "probabilities", "confidence"],
  score: ["type", "score", "probabilities", "legend", "confidence"],
  boolean: ["type", "probability"],
} as const

const indices = (count: number) => {
  const ids: Array<string> = []
  for (let index = 0; index < count; index++) ids.push(String(index))
  return ids
}

// The option keys a choice answers with, or the level indices a score does. The request is in-process code's.
const idsOf = (question: DecisionQuestion): ReadonlyArray<string> | undefined =>
  question.type === "choice" && Predicate.isObject(question.options)
    ? Object.keys(question.options)
    : question.type === "score" && Array.isArray(question.levels)
      ? indices(question.levels.length)
      : undefined

// An answer may echo its question's kind as its type, an option key as its choice, and the question's option keys or
// level indices as the keys of its probabilities and its legend.
const answerEcho = (question: DecisionQuestion): Echo | undefined => {
  if (!Predicate.isObject(question) || !Object.hasOwn(ANSWER_FIELDS, question.type)) return undefined
  const fields: ReadonlyArray<string> = ANSWER_FIELDS[question.type]
  const ids = new Set(idsOf(question))
  return {
    keys: new Set(fields),
    at: (key) =>
      key === "type"
        ? { value: new Set([question.type]) }
        : key === "choice"
          ? { value: ids }
          : key === "probabilities" || key === "legend"
            ? { keys: ids }
            : undefined,
  }
}

const USAGE_FIELDS = new Set(["promptTokens", "completionTokens", "totalTokens", "reasoningTokens", "cachedTokens"])
const usageEcho: Echo = {
  keys: new Set([...USAGE_FIELDS, "cost", "provider", "pricing"]),
  at: (key) =>
    key === "pricing" ? { keys: new Set(["inputPerMillion", "cachedInputPerMillion", "outputPerMillion"]) } : undefined,
}

// F4: the one place a result may echo what the caller supplied: each answer's id, and inside the answer to that question
// its kind, its option keys and its level indices. Nothing else is exempt, metadata and the model included.
export const echoesOf = (questions: DecisionQuestions): Echo => {
  const answers: Echo = {
    keys: new Set(Object.keys(questions)),
    at: (id) => {
      const question: DecisionQuestion | undefined = Object.hasOwn(questions, id) ? questions[id] : undefined
      return question === undefined ? undefined : answerEcho(question)
    },
  }
  return {
    keys: new Set(["model", "answers", "usage", "metadata"]),
    at: (key) => (key === "answers" ? answers : key === "usage" ? usageEcho : undefined),
  }
}

// Containers the walk reads through their data, which their own properties do not show.
const entriesOf = (item: object) => {
  const entries: Array<readonly [unknown, unknown]> = []
  const add = (member: unknown, key: unknown) => {
    entries.push([key, member])
  }
  if (item instanceof Map) item.forEach(add)
  else if (item instanceof Headers) item.forEach(add)
  else if (item instanceof URLSearchParams) item.forEach(add)
  else if (item instanceof FormData) item.forEach(add)
  else return undefined
  return entries
}

// An object whose prototype chain below Object.prototype defines nothing but constructors holds only what its own
// properties show. Any other unknown object can hold data that only its methods return, such as a private field.
const plainData = (item: object) => {
  for (let proto = Object.getPrototypeOf(item); proto !== null && proto !== Object.prototype; ) {
    if (someIndex(Reflect.ownKeys(proto), (key) => key !== "constructor")) return false
    proto = Object.getPrototypeOf(proto)
  }
  return true
}

const keyText = (key: string | symbol) => (typeof key === "string" ? key : (key.description ?? ""))

// F4: every string and key a caller can read from a result without calling a function: the own properties of objects,
// symbols included, the members of arrays, the entries of a Map, a Set, Headers, URLSearchParams and FormData, an
// Error's name, message, stack and cause, and a URL's text. A function, or an object whose data its own properties do
// not show, is opaque. The walk visits each object once and goes on past an opaque one, so a classified value anywhere
// is found.
export const screen = (
  value: unknown,
  classified: (text: string, echoed?: ReadonlySet<string>) => boolean,
  echo?: Echo,
): "classified" | "opaque" | "clean" => {
  const seen = new Set<object>()
  let opaque = false
  const visit = (item: unknown, at?: Echo): boolean => {
    if (typeof item === "string") return classified(item, at?.value)
    if (typeof item === "symbol") return classified(keyText(item))
    if (typeof item === "function") opaque = true
    if (typeof item !== "object" || item === null || seen.has(item)) return false
    seen.add(item)
    if (Array.isArray(item) || item instanceof Set) return someIndex([...item], (member) => visit(member))
    const entries = entriesOf(item)
    if (entries) return someIndex(entries, ([key, member]) => visit(key) || visit(member))
    if (item instanceof URL) return classified(item.href)
    const known = item instanceof Error ? ["name", "message", "stack", "cause"] : []
    if (!(item instanceof Error || item instanceof Date || plainData(item))) opaque = true
    return (
      someIndex(
        Reflect.ownKeys(item),
        (key) =>
          classified(keyText(key), at?.keys) ||
          visit(Reflect.get(item, key), typeof key === "string" ? at?.at?.(key) : undefined),
      ) || someIndex(known, (key) => visit(Reflect.get(item, key)))
    )
  }
  return visit(value, echo) ? "classified" : opaque ? "opaque" : "clean"
}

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
const keyedBy = <S extends Schema.Top>(ids: ReadonlyArray<string>, value: S) =>
  Schema.Record(Schema.String.check(Schema.makeFilter((key: string) => ids.includes(key))), value)

const booleanAnswer = specOf<DecisionBooleanAnswer>()(open({ type: Schema.Literal("boolean"), probability: Unit }))
const choiceAnswer = (ids: ReadonlyArray<string>) =>
  specOf<DecisionChoiceAnswer>()(
    open({
      type: Schema.Literal("choice"),
      choice: Schema.Literals(ids),
      probabilities: keyedBy(ids, Unit),
      confidence: optional(Unit),
    }),
  )
// A score weighs the zero-based level indices, so it lies between 0 and the top index.
const scoreAnswer = (ids: ReadonlyArray<string>) =>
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
  if (!Predicate.isObject(question)) return Schema.Never
  if (question.type === "boolean") return booleanAnswer
  const ids = idsOf(question)
  if (ids === undefined || ids.length === 0) return Schema.Never
  return question.type === "choice" ? choiceAnswer(ids) : scoreAnswer(ids)
}

// F8: the one schema a result decodes against, derived from the spec's types and the request's questions. Every question
// is answered with its kind and no other is, token counts are numbers, keys come from the question's options or levels,
// a score lies within its levels, and every probability and confidence lies in [0, 1].
const resultSchema = (questions: DecisionQuestions) => {
  const answers: Record<string, AnswerSchema> = {}
  for (const [id, question] of Object.entries(questions)) answers[id] = answerSchema(question)
  return specOf<DecisionResult>()(
    open({
      model: Schema.String,
      answers: Schema.Struct(answers),
      usage: Usage,
      metadata: optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  )
}

// Decoding validates only: a valid result is returned as the provider's own object, never the decoded copy.
export const answersRequest = (result: unknown, questions: DecisionQuestions) =>
  Result.isSuccess(Schema.decodeUnknownResult(resultSchema(questions), { onExcessProperty: "error" })(result))
