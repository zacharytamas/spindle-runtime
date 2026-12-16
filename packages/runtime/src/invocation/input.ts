import { Effect } from "effect"
import { z } from "zod"
import { SetupError } from "#runtime/execution/turn.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { toJson } from "#runtime/store/json.ts"
import type { JsonObject } from "#runtime/store/json.ts"
import { someIndex } from "#runtime/untrusted.ts"

export const messageInput = z.strictObject({ message: z.string().regex(/\S/u) })

export const maxInputBytes = 1024 * 1024
export const objectInputError = "Expected a JSON object up to 1 MiB with safe integers."

// Check the same compact object before IPC and at the runtime boundary.
export const snapshotObject = (input: unknown): { message: string; input: JsonObject } | undefined => {
  const message = toJson(input, { strict: true, maxBytes: maxInputBytes })
  if (typeof message !== "string" || !message.startsWith("{")) {
    return undefined
  }
  return { message, input: JSON.parse(message) }
}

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

export const publicInputSchema = (input: z.ZodObject): Record<string, unknown> => {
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

const inputOf = (tool: ToolRegistration, schema: unknown) => {
  const structured = tool.input === "structured"
  if (schema === undefined && !structured) {
    return messageInput
  }
  if (!(schema instanceof z.ZodObject)) {
    throw new TypeError("Expected a side A argument schema")
  }
  for (const [key, field] of Object.entries(schema.shape)) {
    if ((structured && key === "input") || (tool.configId !== undefined && (key === "workspace" || key === "config"))) {
      continue
    }
    if (!(field instanceof z.ZodOptional || field instanceof z.ZodDefault)) {
      throw new TypeError("Missing binding for a required argument")
    }
  }
  return structured ? schema.shape.input : messageInput
}

// Project the current declaration for both discovery and structured execution, without parsing a sample.
export const registeredInput = (tool: ToolRegistration, schema: unknown) =>
  Effect.try({
    try: () => {
      const input = inputOf(tool, schema)
      if (!(input instanceof z.ZodObject)) {
        throw new TypeError("Expected an input object")
      }
      return { inputSchema: publicInputSchema(input), fields: new Set(Object.keys(input.shape)) }
    },
    catch: () => new SetupError({ message: "The side A requiredSchema does not support the registered input" }),
  })
