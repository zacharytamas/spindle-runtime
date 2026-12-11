import type { SkillFileInput, SkillMetadata } from "@standardagents/spec"
import { Array as Arr, Clock, Context, Data, Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { holdsSecret } from "#runtime/execution/redact.ts"
import { refuseHeld, unyielding } from "#runtime/store/database.ts"
import type { Database } from "#runtime/store/database.ts"
import { HandleExpired, SecretInValue } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { text, textColumn } from "#runtime/store/schema.ts"
import type { Text } from "#runtime/store/schema.ts"

// M7 design note rule 15: whose library a call reads and writes. An owner's id is never empty, and the other scopes
// use ''.
export interface Principal {
  readonly scope: "owner" | "local" | "shared"
  readonly ownerId: string
}

export const principalOf = (owner: string | null): Principal =>
  owner === null ? { scope: "local", ownerId: "" } : { scope: "owner", ownerId: owner }

export const shared: Principal = { scope: "shared", ownerId: "" }

// Rule 17: a tenant's change to a skill only the shared library holds.
export class SkillUnauthorized extends Data.TaggedError("SkillUnauthorized")<{ readonly skill: string }> {
  override get message() {
    return "Shared skills can only be modified by an administrator"
  }
}

// Rule 16: a pack that passed validation, its paths normalized and SKILL.md among them.
export interface Pack {
  readonly name: string
  readonly description: string
  readonly version: string | undefined
  readonly files: Arr.NonEmptyReadonlyArray<SkillFileInput>
}

// Rules 18 and 20: a write made through a ThreadState is fenced on its thread and origin, and refuses what its holder's
// secrets would show. The CLI and the admin route write without one.
export interface Fence {
  readonly threadId: string
  readonly origin: WriteOrigin
  readonly secrets: ReadonlySet<string>
}

interface Row {
  readonly id: string
  readonly name: string
  readonly description: Text
  readonly version: Text | null
  readonly enabled: number
  readonly updated_at: number
  readonly files: string
}

const metadataOf = (row: Row): SkillMetadata => {
  const version = text(row.version)
  return {
    name: row.name,
    description: text(row.description),
    ...(version !== null && { version }),
    enabled: row.enabled === 1,
    files: (JSON.parse(row.files) as string[]).toSorted(),
    updatedAt: row.updated_at,
  }
}

// The statements every operation shares.
const queries = ({ sql, selectRun, fence }: Database) => {
  const own = (p: Principal) => sql`scope = ${p.scope} AND owner_id = ${p.ownerId}`
  // Rule 15: an owner also sees the shared library, where a private name, enabled or not, shadows the shared one.
  const visible = (p: Principal) =>
    sql`((${own(p)}) OR (${Number(p.scope === "owner")} = 1 AND scope = 'shared'
      AND name NOT IN (SELECT name FROM skills WHERE ${own(p)})))`
  const rows = (p: Principal, name?: string, scope: "visible" | "own" = "visible") =>
    sql<Row>`SELECT id, name, ${sql.literal(textColumn("description"))}, ${sql.literal(textColumn("version"))},
      enabled, updated_at, (SELECT json_group_array(path) FROM skill_files WHERE skill_id = skills.id) AS files
      FROM skills WHERE ${scope === "own" ? own(p) : visible(p)} ${name === undefined ? sql`` : sql`AND name = ${name}`}
      ORDER BY name`
  const ownId = (p: Principal, name: string) =>
    Effect.map(sql<{ id: string }>`SELECT id FROM skills WHERE ${own(p)} AND name = ${name}`, ([row]) => row?.id)
  const fileOf = (skillId: string, path: string) =>
    Effect.map(
      sql<{ content: Text }>`SELECT ${sql.literal(textColumn("content"))} FROM skill_files
        WHERE skill_id = ${skillId} AND path = ${path}`,
      ([row]) => (row === undefined ? null : text(row.content)),
    )
  // Review finding 7 of M3: the fence opens the transaction and the expiry is checked again last, before the commit.
  const fenced = <A, E, R>(guard: Fence | undefined, write: Effect.Effect<A, E, R>) =>
    unyielding(
      sql.withTransaction(
        Effect.gen(function* () {
          if (guard !== undefined) {
            const refusal = yield* fence(guard.threadId, yield* selectRun(guard.threadId), guard.origin)
            if (refusal) {
              return yield* refusal
            }
          }
          const result = yield* write
          if (guard?.origin.kind === "handle" && guard.origin.expired()) {
            return yield* new HandleExpired()
          }
          return result
        }),
      ),
    )
  return { sql, rows, ownId, fileOf, fenced }
}
type Queries = ReturnType<typeof queries>

// Rule 18: a read of a missing skill or file is null, and every read sees one snapshot.
const reads = ({ sql, rows, fileOf }: Queries) => ({
  list: (p: Principal, includeDisabled: boolean) =>
    Effect.map(rows(p), (found) => found.filter((row) => includeDisabled || row.enabled === 1).map(metadataOf)).pipe(
      unyielding,
    ),
  // Rule 17: one library as an administrator sees it, disabled skills included and the shared ones an owner reads not.
  listOwn: (p: Principal) => Effect.map(rows(p, undefined, "own"), (found) => found.map(metadataOf)).pipe(unyielding),
  get: (p: Principal, name: string) =>
    Effect.gen(function* () {
      const [row] = yield* rows(p, name)
      if (row === undefined) {
        return null
      }
      const skillMd = yield* fileOf(row.id, "SKILL.md")
      return skillMd === null ? null : { metadata: metadataOf(row), skillMd }
    }).pipe(sql.withTransaction, unyielding),
  readFile: (p: Principal, name: string, path: string) =>
    Effect.gen(function* () {
      const [row] = yield* rows(p, name)
      return row === undefined ? null : yield* fileOf(row.id, path)
    }).pipe(sql.withTransaction, unyielding),
})

// Rules 16 and 20: one transaction screens every value it commits, the parsed metadata beside each path and content,
// against the held secrets and replaces the principal's copy, so a refusal leaves the prior files and enabled state.
const replace =
  ({ sql, fenced }: Queries) =>
  (p: Principal, pack: Pack, guard?: Fence) =>
    fenced(
      guard,
      Effect.gen(function* () {
        if (guard !== undefined) {
          const items = [pack.name, pack.description, pack.version, ...pack.files.flatMap((f) => [f.path, f.content])]
          if (holdsSecret(guard.secrets, items)) {
            return yield* new SecretInValue()
          }
          yield* refuseHeld(sql, guard.origin, Effect.succeed(items))
        }
        const updatedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000)
        const values = { scope: p.scope, owner_id: p.ownerId, name: pack.name, description: pack.description }
        const [{ id } = { id: "" }] = yield* sql<{ id: string }>`INSERT INTO skills
          ${sql.insert({ id: crypto.randomUUID(), ...values, version: pack.version ?? null, updated_at: updatedAt })}
          ON CONFLICT (scope, owner_id, name) DO UPDATE SET description = excluded.description,
            version = excluded.version, enabled = 1, updated_at = excluded.updated_at
          RETURNING id`
        yield* sql`DELETE FROM skill_files WHERE skill_id = ${id}`
        yield* sql`INSERT INTO skill_files ${sql.insert(Arr.map(pack.files, (file) => ({ skill_id: id, ...file })))}`
        const files = JSON.stringify(pack.files.map((file) => file.path))
        return metadataOf({ id, ...values, version: pack.version ?? null, enabled: 1, updated_at: updatedAt, files })
      }),
    )

// Rule 17: a change reaches only the caller's own copy. A name only the shared library holds refuses, and a name the
// caller cannot see is false.
const change =
  ({ rows, ownId, fenced }: Queries) =>
  (p: Principal, name: string, guard: Fence | undefined, write: (id: string) => Effect.Effect<unknown, SqlError>) =>
    fenced(
      guard,
      Effect.gen(function* () {
        const id = yield* ownId(p, name)
        if (id !== undefined) {
          yield* write(id)
          return true
        }
        if ((yield* rows(p, name)).length > 0) {
          return yield* new SkillUnauthorized({ skill: name })
        }
        return false
      }),
    )

export const makeSkillStore = (db: Database) => {
  const { sql } = db
  const statements = queries(db)
  const ownCopy = change(statements)
  return {
    ...reads(statements),
    install: replace(statements),
    setEnabled: (p: Principal, name: string, enabled: boolean, guard?: Fence) =>
      ownCopy(p, name, guard, (id) => sql`UPDATE skills SET enabled = ${Number(enabled)} WHERE id = ${id}`),
    remove: (p: Principal, name: string, guard?: Fence) =>
      ownCopy(p, name, guard, (id) => sql`DELETE FROM skills WHERE id = ${id}`),
  }
}

export class SkillStore extends Context.Service<SkillStore, ReturnType<typeof makeSkillStore>>()(
  "spindle/SkillStore",
) {}
