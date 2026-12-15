import { Effect, Predicate } from "effect"

export const isTable = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value) && !(value instanceof Date)

export const unknownField = (where: string, table: Record<string, unknown>, allowed: ReadonlySet<string>) => {
  const extra = Object.keys(table).find((key) => !allowed.has(key))
  return extra === undefined ? Effect.void : Effect.fail(`${where}: unknown field ${JSON.stringify(extra)}`)
}
