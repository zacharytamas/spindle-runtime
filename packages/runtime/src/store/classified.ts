import { Effect, Predicate } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { isPlain, mapStrings, redactor } from "#runtime/execution/redact.ts"
import { openClassified, sealClassified } from "#runtime/store/sealed.ts"

// Follow-up items 10 and 16: an admission's secret set joins its tree's sealed classifications in the admission's
// transaction, and a claim reads them before its run starts. Values are only ever added, so older pending work keeps
// what it needs. A value no source classifies any more stays classified for the tree, which over-redacts.

const rootOf = (sql: SqlClient, threadId: string) =>
  Effect.map(
    sql<{
      id: string
      classified: string | null
      settings_json: string | null
      deleting_at: number | null
      purged_at: number | null
    }>`SELECT r.id, r.classified, r.settings_json, r.deleting_at, r.purged_at FROM threads t
      JOIN threads r ON r.id = t.root_id WHERE t.id = ${threadId}`,
    ([row]) =>
      row && {
        id: row.id,
        rawClassified: row.classified,
        settingsJson: row.settings_json,
        deletingAt: row.deleting_at,
        purgedAt: row.purged_at,
        values: row.classified === null ? [] : openClassified(sql, row.id, row.classified),
      },
  )

const redactSettingsJson = (raw: string, secrets: ReadonlySet<string>): string => {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Predicate.isObject(parsed) || !isPlain(parsed) || Array.isArray(parsed)) {
      return raw
    }
    const redact = redactor(secrets)
    const updated: Record<string, unknown> = {}
    for (const key of Object.keys(parsed)) {
      const desc = Object.getOwnPropertyDescriptor(parsed, key)
      if (desc === undefined) {
        continue
      }
      const next =
        (key === "providerOptions" || key === "responseFormat") && desc.value !== undefined
          ? mapStrings(desc.value, redact, redact)
          : desc.value
      Object.defineProperty(updated, key, {
        value: next,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    const serialized = JSON.stringify(updated)
    return serialized === raw ? raw : serialized
  } catch {
    return raw
  }
}

export const classify = (sql: SqlClient, threadId: string, values: ReadonlySet<string>) =>
  Effect.gen(function* () {
    if (values.size === 0) {
      return
    }
    const root = yield* rootOf(sql, threadId)
    if (root === undefined || root.deletingAt !== null || root.purgedAt !== null) {
      return
    }
    const union = new Set(root.values)
    for (const value of values) {
      union.add(value)
    }
    const classifiedChanged = union.size > root.values.length
    const nextSettings =
      root.settingsJson !== null && union.size > 0 ? redactSettingsJson(root.settingsJson, union) : root.settingsJson
    const settingsChanged = nextSettings !== root.settingsJson
    if (!classifiedChanged && !settingsChanged) {
      return
    }
    const nextClassified = classifiedChanged ? sealClassified(sql, root.id, [...union]) : root.rawClassified
    yield* sql`UPDATE threads SET classified = ${nextClassified}, settings_json = ${nextSettings}
      WHERE id = ${root.id} AND deleting_at IS NULL AND purged_at IS NULL`
  })

export const classifiedOf = (sql: SqlClient, threadId: string) =>
  Effect.map(rootOf(sql, threadId), (root) => root?.values ?? [])
