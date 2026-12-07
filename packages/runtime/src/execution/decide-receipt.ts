import type { DecisionRequest } from "@standardagents/spec"
import { Predicate } from "effect"
import { someIndex } from "#runtime/untrusted.ts"

// M4-5 fix round 1, finding F4: what the receipt screen checks in a provider's result before the caller sees it.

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
