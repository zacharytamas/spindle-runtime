import { z } from "zod"

const messages = {
  invalid_input: "Expected only a nonblank message string.",
  invalid_config: "Cannot load the registered agent or its settings.",
  needs_input: "The agent needs human input.",
  no_result: "The agent stopped without the requested result.",
  failed: "The invocation failed.",
  cancelled: "The invocation was cancelled.",
  timeout: "The invocation exceeded its deadline.",
}

type Code = keyof typeof messages

export const invocationResult = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), text: z.string() }),
  z.strictObject({
    ok: z.literal(false),
    code: z.custom<Code>((code) => typeof code === "string" && Object.hasOwn(messages, code)),
    message: z.string(),
  }),
])
export type InvocationResult = z.infer<typeof invocationResult>

export const failure = (code: Code, message = messages[code]) => ({ ok: false as const, code, message })
