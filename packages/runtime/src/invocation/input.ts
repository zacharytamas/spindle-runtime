import { z } from "zod"
import { someIndex } from "#runtime/untrusted.ts"

export const messageInput = z.strictObject({ message: z.string().regex(/\S/u) })

// JSON Schema patterns have no flags and Zod emits only the regex source.
const unsupportedCheck = (check: z.core.$ZodCheck) => {
  if (check instanceof z.core.$ZodCheckRegex) {
    const { flags } = check._zod.def.pattern
    return flags !== "" && flags !== "u"
  }
  return check._zod.def.check === "overwrite"
}

// Inspect bounds before the exporter serializes non-finite numbers as null.
const checkBounds = ({ jsonSchema }: { jsonSchema: z.core.JSONSchema.BaseSchema }) => {
  for (const bound of [
    jsonSchema.minimum,
    jsonSchema.maximum,
    jsonSchema.exclusiveMinimum,
    jsonSchema.exclusiveMaximum,
    jsonSchema.multipleOf,
  ]) {
    if (bound !== undefined && !Number.isFinite(bound)) {
      throw new TypeError("Expected a finite bound")
    }
  }
  for (const length of [jsonSchema.minLength, jsonSchema.maxLength, jsonSchema.minItems, jsonSchema.maxItems]) {
    if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) {
      throw new TypeError("Expected a nonnegative integer length")
    }
  }
}

// Check the entire public subtree before conversion. Zod's exporter evaluates default factories
// and includes arbitrary metadata (even overrides of the generated properties) by default.
const inspect = (node: unknown, metadata: z.core.$ZodRegistry<{ description: string }>, seen: Set<unknown>) => {
  if (seen.has(node)) {
    return
  }
  seen.add(node)
  if (!(node instanceof z.ZodType) || someIndex(node.def.checks ?? [], unsupportedCheck)) {
    throw new Error("Unsupported input declaration")
  }
  if (typeof node.description === "string") {
    metadata.add(node, { description: node.description })
  }
  if (node instanceof z.ZodObject && node.def.catchall instanceof z.ZodNever) {
    for (const field of Object.values(node.shape)) {
      inspect(field, metadata, seen)
    }
    return
  }
  if (node instanceof z.ZodOptional || node instanceof z.ZodNullable) {
    inspect(node.unwrap(), metadata, seen)
    return
  }
  if (node instanceof z.ZodArray) {
    inspect(node.element, metadata, seen)
    return
  }
  if (node instanceof z.ZodEnum && !someIndex(node.options, (value) => typeof value !== "string")) {
    return
  }
  if (
    (node instanceof z.ZodString || node instanceof z.ZodBoolean || node instanceof z.ZodNumber) &&
    !node.def.coerce
  ) {
    return
  }
  throw new Error("Unsupported input declaration")
}

export const publicInputSchema = (input: unknown): Record<string, unknown> => {
  if (!(input instanceof z.ZodObject)) {
    throw new TypeError("Expected an input object")
  }
  const metadata = z.registry<{ description: string }>()
  inspect(input, metadata, new Set())
  const { $schema: _, ...schema } = input.toJSONSchema({
    io: "input",
    metadata,
    cycles: "throw",
    override: checkBounds,
  })
  return schema
}
