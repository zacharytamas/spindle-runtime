import { z } from "zod"
import type { StopToolOutcome } from "#runtime/execution/step.ts"
import { snapshotObject } from "#runtime/invocation/input.ts"
import type { JsonObject } from "#runtime/store/json.ts"
import { parseJson } from "#runtime/store/json.ts"

const nonblank = z.string().regex(/\S/u)

// A record schema would rebuild the object and drop an own "__proto__" key.
const resultObject = z.custom<JsonObject>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
)

const question = z.strictObject({ id: nonblank, prompt: nonblank })

const turn = {
  questions: z
    .array(question)
    .min(1)
    .refine((list) => new Set(list.map(({ id }) => id)).size === list.length),
  progress: z.string().optional(),
  result: resultObject.optional(),
}

const questionTurn = z.strictObject(turn)

const interactiveResponse = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("needs_input"), continuation: nonblank, ...turn }),
  z.strictObject({ status: z.literal("completed"), result: resultObject }),
])
export type InteractiveResponse = z.infer<typeof interactiveResponse>

const answer = z.strictObject({ id: nonblank, answer: nonblank })
type Answer = z.infer<typeof answer>

const answerRequest = z.strictObject({ continuation: nonblank, answers: z.array(answer).min(1) })

const decode = <T>(schema: z.ZodType<T>, value: unknown) => {
  const snapshot = snapshotObject(value)
  return snapshot && schema.safeParse(snapshot.input).data
}

export const decodeQuestion = (outcome: StopToolOutcome | undefined) =>
  outcome?.status === "success" && !outcome.ambiguous ? decode(questionTurn, outcome.value) : undefined

export const decodeCompletion = (text: string | undefined) => snapshotObject(parseJson(text))?.input

export const decodeResponse = (response: unknown) => decode(interactiveResponse, response)

export const decodeAnswers = (input: unknown) => decode(answerRequest, input)

export const normalizeAnswers = (expected: readonly string[], answers: readonly Answer[]) => {
  if (answers.length === 0 || answers.length !== expected.length) {
    return undefined
  }
  const byId = new Map(answers.map((item) => [item.id, item]))
  const ordered: Answer[] = []
  for (const id of expected) {
    const item = byId.get(id)
    if (item === undefined) {
      return undefined
    }
    byId.delete(id)
    ordered.push(item)
  }
  return ordered
}
