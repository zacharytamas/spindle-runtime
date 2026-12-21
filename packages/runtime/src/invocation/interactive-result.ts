import { z } from "zod"
import { screenJson } from "#runtime/execution/redact.ts"
import type { StopToolOutcome } from "#runtime/execution/step.ts"
import { snapshotObject } from "#runtime/invocation/input.ts"
import { failed, failure, invocationResult, maxMessageLength } from "#runtime/invocation/result.ts"
import type { JsonObject } from "#runtime/store/json.ts"
import { parseJson } from "#runtime/store/json.ts"

// The alias, in MCP and on the command line, that answers an interactive tool's questions.
export const answerName = "spindle_answer"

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
type InteractiveResponse = z.infer<typeof interactiveResponse>

const retryMessages = {
  expired: "The round expired.",
  conflict: "The conversation changed and can no longer accept these answers.",
  in_progress: "Spindle is processing these answers. Retry with the same continuation and answers.",
  already_answered: "Spindle already accepted different answers for this continuation.",
  outcome_unknown:
    "Spindle accepted these answers but could not confirm the outcome. It will not send the answers again.",
}

export const retryFailure = (code: keyof typeof retryMessages) => ({
  ok: false as const,
  code,
  message: retryMessages[code],
})

export type InteractiveResult =
  | { readonly ok: true; readonly response: InteractiveResponse }
  | ReturnType<typeof failure>
  | ReturnType<typeof retryFailure>

const answer = z.strictObject({ id: nonblank, answer: nonblank })
type Answer = z.infer<typeof answer>

const answerRequest = z.strictObject({ continuation: nonblank, answers: z.array(answer).min(1) })

export const interactiveSchemas = (): {
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
} => {
  const { $schema: _, ...inputSchema } = answerRequest.toJSONSchema({ io: "input" })
  const { $schema: _dialect, ...response } = interactiveResponse.toJSONSchema({
    unrepresentable: ({ zodSchema }) => (zodSchema === resultObject ? { type: "object" } : "throw"),
  })
  return { inputSchema, outputSchema: { ...response, type: "object" } }
}

const decode = <T>(schema: z.ZodType<T>, value: unknown) => {
  const snapshot = snapshotObject(value)
  return snapshot && schema.safeParse(snapshot.input).data
}

export const decodeQuestion = (outcome: StopToolOutcome | undefined) =>
  outcome?.status === "success" && !outcome.ambiguous ? decode(questionTurn, outcome.value) : undefined

export const decodeCompletion = (text: string | undefined) => snapshotObject(parseJson(text))?.input

export const decodeResponse = (response: unknown) => decode(interactiveResponse, response)

const message = z.string().max(maxMessageLength)

export const interactiveWorkerReply = z.union([
  z.strictObject({
    ok: z.literal(true),
    response: z.custom<InteractiveResponse>((response) => decodeResponse(response) !== undefined),
  }),
  failed.extend({ message }),
  z.strictObject({
    ok: z.literal(false),
    code: z.custom<keyof typeof retryMessages>(
      (code) => typeof code === "string" && Object.hasOwn(retryMessages, code),
    ),
    message,
  }),
])

const savedSuccess = z.strictObject({ ok: z.literal(true), response: z.unknown() })

export const decodeReceipt = (saved: string): InteractiveResult | undefined => {
  const value = parseJson(saved)
  const savedFailure = invocationResult.safeParse(value).data
  if (savedFailure?.ok === false) {
    return savedFailure.message === failure(savedFailure.code).message ? savedFailure : undefined
  }
  const response = decodeResponse(savedSuccess.safeParse(value).data?.response)
  return response && { ok: true, response }
}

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

// Only agent content is subject to redaction. Spindle supplies the status and continuation.
export const screenResponse = (response: InteractiveResponse, secrets: ReadonlySet<string>) => {
  if (response.status === "completed") {
    const result = screenJson(response.result, secrets)
    return result && decodeResponse({ status: response.status, result })
  }
  const { status, continuation, ...content } = response
  const screened = screenJson(content, secrets)
  return screened && decodeResponse({ status, continuation, ...screened })
}
