import { Effect } from "effect"
import type { Path } from "effect"
import { isTable, unknownField } from "#runtime/operator/table.ts"

export interface ToolRegistration {
  readonly project: string
  readonly agent: string
  readonly description?: string
  readonly configId?: string
  readonly input: "message" | "structured"
  readonly completion: "session" | "reply" | "interactive"
}

const FIELDS: ReadonlySet<string> = new Set(["project", "agent", "description", "config_id", "input", "completion"])
const ALIAS = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u

const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim() !== ""

const registration = Effect.fnUntraced(function* (alias: string, raw: unknown, path: Path.Path) {
  if (!ALIAS.test(alias)) {
    return yield* Effect.fail(
      "tools: an alias must start with a letter, digit or underscore and use only ASCII letters, digits, underscores, dots or hyphens",
    )
  }
  const where = `tools.${alias}`
  if (!isTable(raw)) {
    return yield* Effect.fail(`${where} must be a table`)
  }
  yield* unknownField(where, raw, FIELDS)
  const { project, agent, description, config_id: configId, input = "message", completion = "session" } = raw
  if (typeof project !== "string" || !path.isAbsolute(project) || project.includes("\0")) {
    return yield* Effect.fail(`${where}: project must be an absolute path`)
  }
  if (!nonblank(agent)) {
    return yield* Effect.fail(`${where}: agent must be a nonblank string`)
  }
  if (description !== undefined && !nonblank(description)) {
    return yield* Effect.fail(`${where}: description must be a nonblank string`)
  }
  if (configId !== undefined && !nonblank(configId)) {
    return yield* Effect.fail(`${where}: config_id must be a nonblank string`)
  }
  if (input !== "message" && input !== "structured") {
    return yield* Effect.fail(`${where}: input must be message or structured`)
  }
  if (completion !== "session" && completion !== "reply" && completion !== "interactive") {
    return yield* Effect.fail(`${where}: completion must be session, reply or interactive`)
  }
  return {
    project,
    agent,
    ...(description !== undefined && { description }),
    ...(configId !== undefined && { configId }),
    input,
    completion,
  } satisfies ToolRegistration
})

export const toolsOf = Effect.fnUntraced(function* (path: Path.Path, raw: unknown = {}) {
  if (!isTable(raw)) {
    return yield* Effect.fail("tools must be a table")
  }
  const tools = new Map<string, ToolRegistration>()
  for (const [alias, entry] of Object.entries(raw)) {
    tools.set(alias, yield* registration(alias, entry, path))
  }
  return tools
})
