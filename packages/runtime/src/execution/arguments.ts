import type { PromptDefinition } from "@standardagents/spec"
import { Effect, Predicate } from "effect"
import { isPlain } from "#runtime/execution/redact.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import type { Loaded } from "#runtime/execution/turn.ts"

interface ValidationOptions {
  // Design note rule C42: how a caller registers the schema's promise as a callback of its execution.
  readonly call?: <A>(parse: () => Promise<A>) => Promise<A>
  readonly issue?: ((path: readonly PropertyKey[]) => string | undefined) | undefined
}

export const validatedArguments = Effect.fnUntraced(function* (
  prompt: Loaded<PromptDefinition>,
  args: Readonly<Record<string, unknown>>,
  options: ValidationOptions = {},
) {
  const schema = prompt.value.requiredSchema
  if (!schema) {
    return undefined
  }
  const invalid = () =>
    new SetupError({ message: `Arguments for prompt ${prompt.qualifiedName} do not match its requiredSchema` })
  const parse = () => schema.safeParseAsync(structuredClone(args))
  const result = yield* Effect.tryPromise({ try: () => (options.call ? options.call(parse) : parse()), catch: invalid })
  if (!result?.success) {
    const path = result?.error?.issues?.[0]?.path
    const message = Array.isArray(path) ? options.issue?.(path) : undefined
    return yield* message === undefined ? invalid() : new SetupError({ message })
  }
  return yield* Effect.try({
    try: () => {
      const output: unknown = result.data
      if (!Predicate.isObject(output) || Array.isArray(output) || !isPlain(output)) {
        throw invalid()
      }
      return Object.fromEntries(Object.entries(output))
    },
    catch: invalid,
  })
})
