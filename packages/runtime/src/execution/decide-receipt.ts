import type { DecisionQuestion, DecisionQuestions, DecisionRequest } from "@standardagents/spec"
import { Predicate } from "effect"
import { everyIndex, someIndex } from "#runtime/untrusted.ts"

// M4-5 fix round 1, findings F4 and F8: what the receipt screen checks in a provider's result before the caller sees it.

// F4: the identifiers the caller's own request holds, which an answer echoes as its id, its choice and its level indices,
// and the spec's answer kinds. Each passed the outgoing screen, so an exact match with one discloses nothing the caller
// did not send.
export const suppliedBy = (request: DecisionRequest) => {
  const supplied = new Set<string>([request.model, "choice", "score", "boolean"])
  for (const [id, question] of Object.entries(request.questions)) {
    supplied.add(id)
    if (question.type === "choice" && Predicate.isObject(question.options))
      for (const key of Object.keys(question.options)) supplied.add(key)
    if (question.type === "score" && Array.isArray(question.levels))
      for (let index = 0; index < question.levels.length; index++) supplied.add(String(index))
  }
  return supplied
}

// F4: every string and key a caller can read or print from a result: the own enumerable keys and values of any object,
// as JSON keeps them, the own properties of an Error, which hold its message, stack and cause, the members of a Map or a
// Set, and what a toJSON method returns. Each object is walked once.
export const holdsClassified = (value: unknown, classified: (text: string) => boolean) => {
  const seen = new Set<object>()
  const visit = (item: unknown): boolean => {
    if (typeof item === "string") return classified(item)
    if (typeof item !== "object" || item === null || seen.has(item)) return false
    seen.add(item)
    if (Array.isArray(item)) return someIndex(item, visit)
    if (item instanceof Map) return someIndex([...item], ([key, member]) => visit(key) || visit(member))
    if (item instanceof Set) return someIndex([...item], visit)
    const keys = item instanceof Error ? Object.getOwnPropertyNames(item) : Object.keys(item)
    if (someIndex(keys, (key) => classified(key) || visit(Reflect.get(item, key)))) return true
    const toJSON: unknown = Reflect.get(item, "toJSON")
    return typeof toJSON === "function" && visit(Reflect.apply(toJSON, item, []))
  }
  return visit(value)
}

const unit = (value: unknown) => typeof value === "number" && value >= 0 && value <= 1
const distribution = (value: unknown) => Predicate.isObject(value) && everyIndex(Object.values(value), unit)

// F8: an answer of its question's kind, every probability and confidence in [0, 1], a choice among the question's
// options, and a score within its levels, whose zero-based indices it weighs.
const answers = (question: DecisionQuestion, answer: unknown) => {
  if (!Predicate.isObject(answer) || answer.type !== question.type) return false
  if (question.type === "boolean") return unit(answer.probability)
  if (!distribution(answer.probabilities) || !(answer.confidence === undefined || unit(answer.confidence))) return false
  if (question.type === "choice")
    return (
      typeof answer.choice === "string" &&
      Predicate.isObject(question.options) &&
      Object.hasOwn(question.options, answer.choice)
    )
  const { score } = answer
  const top = Array.isArray(question.levels) ? question.levels.length - 1 : -1
  return typeof score === "number" && score >= 0 && score <= top && Predicate.isObject(answer.legend)
}

// F8: a result Spindle refuses rather than alters: one that lacks a required field, or does not answer exactly the
// request's questions, each with an answer of its kind and its numbers in their domains.
export const malformed = (result: Readonly<Record<string, unknown>>, questions: DecisionQuestions) => {
  const given = result.answers
  if (typeof result.model !== "string" || !Predicate.isObject(result.usage) || !Predicate.isObject(given)) return true
  if (result.metadata !== undefined && !Predicate.isObject(result.metadata)) return true
  const ids = Object.keys(questions)
  const answered = (id: string) => {
    const question = questions[id]
    return question !== undefined && Object.hasOwn(given, id) && answers(question, given[id])
  }
  return Object.keys(given).length !== ids.length || !everyIndex(ids, answered)
}
