import { Data, Effect, FileSystem, Option, Predicate, Result } from "effect"
import { Base64 } from "effect/encoding"
import type { SqlClient } from "effect/sql/SqlClient"
import { keyId, open, openClassifications, openFor, seal, sealClassifications, sealFor } from "#platform"
import { transferMarker, transferOf } from "#runtime/execution/redact.ts"
import type { ThreadEnv } from "#runtime/store/model.ts"
import { text, textColumn } from "#runtime/store/schema.ts"
import type { Text } from "#runtime/store/schema.ts"
import { everyIndex } from "#runtime/untrusted.ts"

// Design note section 8, rules 31 to 35: every thread_env value is sealed in its own row. This module is the only code
// that seals or opens one, and the only reader of the key the runtime settings supply.

class InvalidSealedEnv extends Data.TaggedError("InvalidSealedEnv")<{
  readonly threadId: string
  readonly variable: string
}> {
  override get message() {
    return `the stored value of ${JSON.stringify(this.variable)} on thread ${this.threadId} does not open with this database's encryption key`
  }
}

class InvalidEncryptionKey extends Data.TaggedError("InvalidEncryptionKey")<{ readonly reason: string }> {
  override get message() {
    return `the encryption key cannot be used: ${this.reason}`
  }
}

class EncryptionKeyMismatch extends Data.TaggedError("EncryptionKeyMismatch") {
  override get message() {
    return "the database is bound to another encryption key, so Spindle opened nothing. Use the key that sealed it."
  }
}

class ProjectMismatch extends Data.TaggedError("ProjectMismatch")<{ readonly recorded: string }> {
  override get message() {
    return `the database belongs to the project at ${this.recorded}, so Spindle opened nothing. Run the command for that project.`
  }
}

const DIRECT = "SPINDLE_ENCRYPTION_KEY"
const FROM_FILE = "SPINDLE_ENCRYPTION_KEY_FILE"

// The private record of rule 26, as M4-1's snapshot holds it.
export type KeySettings = ReadonlyMap<string, Result.Result<string | undefined, unknown>>

// Rule 33: canonical padded base64 of exactly 32 bytes. The round trip refuses missing padding, set pad bits, and
// whitespace. No message holds the text.
const parsed = (encoded: string, source: string) => {
  const decoded = Base64.decode(encoded)
  return Result.isSuccess(decoded) && decoded.success.length === 32 && Base64.encode(decoded.success) === encoded
    ? Effect.succeed(decoded.success)
    : Effect.fail(new InvalidEncryptionKey({ reason: `${source} must hold the canonical padded base64 of 32 bytes` }))
}

const setting = (settings: KeySettings, name: string) => {
  const answer = settings.get(name) ?? Result.succeed(undefined)
  return Result.isFailure(answer)
    ? Effect.fail(new InvalidEncryptionKey({ reason: `${name} could not be read` }))
    : Effect.succeed(answer.success)
}

// Rule 33: the key the settings name, undefined when neither is set. A file may end in one newline. Audit fix round 1,
// findings 3 and 5: the refusal never names the setting's value, which may be a key pasted there, and the file's bytes
// are decoded with any byte order mark kept, so a mark fails the canonical check.
const decodeKey = Effect.fnUntraced(function* (settings: KeySettings) {
  const inline = yield* setting(settings, DIRECT)
  const file = yield* setting(settings, FROM_FILE)
  if (inline !== undefined && file !== undefined) {
    return yield* new InvalidEncryptionKey({ reason: `set ${DIRECT} or ${FROM_FILE}, not both` })
  }
  if (file === undefined) {
    return inline === undefined ? undefined : yield* parsed(inline, DIRECT)
  }
  const fs = yield* FileSystem.FileSystem
  const bytes = yield* fs
    .readFile(file)
    .pipe(Effect.mapError(() => new InvalidEncryptionKey({ reason: `${FROM_FILE} names a file that cannot be read` })))
  const content = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)
  return yield* parsed(content.endsWith("\n") ? content.slice(0, -1) : content, `the file ${FROM_FILE} names`)
})

// Rule 33: a :memory: database lives no longer than its process, so the process's own random key seals it.
export const processKey = crypto.getRandomValues(new Uint8Array(32))

export const fileKey = (settings: KeySettings) =>
  decodeKey(settings).pipe(
    Effect.filterOrFail(
      Predicate.isNotUndefined,
      () => new InvalidEncryptionKey({ reason: `a file database needs ${DIRECT} or ${FROM_FILE}` }),
    ),
  )

// Rule 33: settings that are not a key refuse whatever the database. A file database needs one.
export const databaseKey = (filename: string, settings: KeySettings) =>
  filename === ":memory:" ? Effect.as(decodeKey(settings), processKey) : fileKey(settings)

// The store's client carries its database's key, so every statement the store runs, and every callback it hands the
// client to, seals and opens with that key. The migrator's client carries it too.
const keys = new WeakMap<SqlClient, Uint8Array>()
export const keyed = (sql: SqlClient, key: Uint8Array) => {
  keys.set(sql, key)
  return sql
}
const keyOf = (sql: SqlClient) => {
  const key = keys.get(sql)
  if (key === undefined) {
    throw new Error("Spindle used thread_env through a client that no store opened")
  }
  return key
}

// Client API design note rule 37 (B2): a process epoch that rises before the SQL of every write that can change what a
// thread's rows classify. Every environment and classification write seals first, and setAgent raises it itself.
let epoch = 0
export const classificationEpoch = () => epoch
export const reclassifying = () => {
  epoch += 1
}

// Rule 31: a fresh nonce for every seal, bound to the row's thread and name.
export const sealEnv = (sql: SqlClient, threadId: string, name: string, value: string) => {
  reclassifying()
  return seal(keyOf(sql), threadId, name, value)
}

// Follow-up items 10 and 16: the classifications a tree's outstanding work needs, sealed on its root for their own
// purpose (M4-3b fix round 1, F4), so neither this envelope nor a thread_env row's opens in the other's place.
// M7 design note rule 19: a tree with transferred pairs seals the v2 record, so a short value keeps its name across a
// restart. A tree without one keeps the list an older Spindle opens.
export const sealClassified = (sql: SqlClient, rootId: string, values: readonly string[]) => {
  reclassifying()
  const transfers = values.flatMap((value) => {
    const pair = transferOf(value)
    return pair === undefined ? [] : [pair]
  })
  const record =
    transfers.length === 0
      ? values
      : { v: 2, values: values.filter((value) => transferOf(value) === undefined), transfers }
  return sealClassifications(keyOf(sql), rootId, JSON.stringify(record))
}

const isStrings = (values: unknown): values is readonly string[] =>
  Array.isArray(values) && everyIndex(values, (value) => typeof value === "string")
const isPair = (pair: unknown): pair is readonly [string, string] => isStrings(pair) && pair.length === 2

// A record's members, a v2 record's transferred pairs as the markers a secret set holds, or undefined for another shape.
const membersOf = (record: unknown): readonly string[] | undefined => {
  if (isStrings(record)) {
    return record
  }
  if (typeof record !== "object" || record === null || !("v" in record) || record.v !== 2) {
    return undefined
  }
  const values = "values" in record ? record.values : undefined
  const transfers: unknown = "transfers" in record ? record.transfers : undefined
  if (
    !isStrings(values) ||
    !Array.isArray(transfers) ||
    !everyIndex<unknown, readonly [string, string]>(transfers, isPair)
  ) {
    return undefined
  }
  return [...values, ...transfers.map(([name, value]) => transferMarker(name, value))]
}

// A root's classifications that do not open are a defect: the run that needs them must not start without them.
export const openClassified = (sql: SqlClient, rootId: string, envelope: string): readonly string[] => {
  const members = membersOf(JSON.parse(openClassifications(keyOf(sql), rootId, envelope)))
  if (members === undefined) {
    throw new Error(`the classifications of thread ${rootId} are neither a list of strings nor a v2 record`)
  }
  return members
}

// A refused create can include a value that only a later POST will classify. Bind each field to its own request and role.
type RequestField = "input" | "validated"
const requestField = (id: string, field: RequestField) => ["spindle/env-request-field/v1", id, field]
export const sealRequestField = (sql: SqlClient, id: string, field: RequestField, json: string) =>
  sealFor(keyOf(sql), requestField(id, field), json)
export const openRequestField = (sql: SqlClient, id: string, field: RequestField, envelope: string) =>
  openFor(keyOf(sql), requestField(id, field), envelope)

// Server rule 46: a bootstrap POST's values, a JSON object of names to strings, bound to their request. They stand in
// env_requests only while the POST's transaction stages them.
const requestValues = (requestId: string) => ["spindle/env-request/v1", requestId]
export const sealRequestValues = (sql: SqlClient, requestId: string, values: Readonly<Record<string, string>>) =>
  sealFor(keyOf(sql), requestValues(requestId), JSON.stringify(values))
export const openRequestValues = (sql: SqlClient, requestId: string, envelope: string): ReadonlyMap<string, string> =>
  new Map(Object.entries(stringsOf(openFor(keyOf(sql), requestValues(requestId), envelope), requestId)))

// Rule 45: the definition records the refused call's scope read, each bound to its request and part, so a definition's
// value, which may be a credential, is never copied into the database in plain text.
const requestScope = (requestId: string, part: string) => ["spindle/env-request-scope/v1", requestId, part]
export const sealRequestScope = (
  sql: SqlClient,
  requestId: string,
  part: string,
  record: Readonly<Record<string, string>>,
) => sealFor(keyOf(sql), requestScope(requestId, part), JSON.stringify(record))
export const openRequestScope = (sql: SqlClient, requestId: string, part: string, envelope: string) =>
  stringsOf(openFor(keyOf(sql), requestScope(requestId, part), envelope), requestId)

// Fix round 1, F8: the attachment selector of a refused create as its caller named it, which may hold a classified
// value, so a POST resolves the files the caller named and never a redacted spelling.
const requestFiles = (requestId: string) => ["spindle/env-request-files/v1", requestId]
export const sealRequestFiles = (sql: SqlClient, requestId: string, files: readonly unknown[]) =>
  sealFor(keyOf(sql), requestFiles(requestId), JSON.stringify(files))
export const openRequestFiles = (sql: SqlClient, requestId: string, envelope: string): readonly unknown[] => {
  const files: unknown = JSON.parse(openFor(keyOf(sql), requestFiles(requestId), envelope))
  if (!Array.isArray(files)) {
    throw new TypeError(`the sealed files of request ${requestId} are not an array`)
  }
  return files
}

const continuation = ["spindle/invocation-continuation/v1"]
export const sealContinuation = (key: Uint8Array, locator: string) => sealFor(key, continuation, locator)
export const openContinuation = Option.liftThrowable((key: Uint8Array, token: string) =>
  openFor(key, continuation, token),
)

export type RoundPart = "questions" | "answers" | "response"
type RoundPlace = readonly [store: string, root: string, round: string]
const roundPurpose = (part: RoundPart, place: RoundPlace) => ["spindle/invocation-round/v1", part, ...place]
export const sealRound = (sql: SqlClient, part: RoundPart, place: RoundPlace, value: string) =>
  sealFor(keyOf(sql), roundPurpose(part, place), value)
export const openRound = (sql: SqlClient, part: RoundPart, place: RoundPlace, envelope: string) =>
  openFor(keyOf(sql), roundPurpose(part, place), envelope)

// An envelope that opens to anything but an object of strings is a defect, so no partial map reaches a transfer.
const stringsOf = (plaintext: string, requestId: string): Readonly<Record<string, string>> => {
  const values: unknown = JSON.parse(plaintext)
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new Error(`the sealed values of request ${requestId} are not an object`)
  }
  const entries = Object.entries(values)
  if (!everyIndex(entries, ([, value]) => typeof value === "string")) {
    throw new Error(`the sealed values of request ${requestId} are not all strings`)
  }
  return Object.fromEntries(entries)
}

interface SealedRow {
  readonly thread_id: string
  readonly name: Text
  readonly sealed: Text
  readonly type: ThreadEnv["type"]
  readonly transfer: 0 | 1
  readonly origin: string | null
}

// Rule 32: the one row decoder. A value opens only in its own row, and a row that does not is a typed error, never text.
const openRow = (key: Uint8Array, row: SealedRow): Result.Result<ThreadEnv, InvalidSealedEnv> => {
  const name = text(row.name)
  try {
    const value = open(key, row.thread_id, name, text(row.sealed))
    return Result.succeed({ name, value, type: row.type, transfer: row.transfer === 1, origin: row.origin })
  } catch {
    return Result.fail(new InvalidSealedEnv({ threadId: row.thread_id, variable: name }))
  }
}

const columns = `thread_id, ${textColumn("name")}, ${textColumn("sealed")}, type, transfer, origin`

// Rule 32: every read of thread_env, which selects thread_id with sealed so that each row opens in place.
// Follow-up M4-15: it orders by the table's name, not the read column's alias, so the primary key gives the order and
// no read sorts in a temporary B-tree.
export const envRows = (sql: SqlClient, threadId: string, name?: string) =>
  Effect.flatMap(
    sql<SealedRow>`SELECT ${sql.literal(columns)} FROM thread_env
      WHERE ${name === undefined ? sql`thread_id = ${threadId}` : sql`thread_id = ${threadId} AND name = ${name}`}
      ORDER BY thread_env.name`,
    (rows) => Effect.forEach(rows, (row) => Effect.fromResult(openRow(keyOf(sql), row)), { concurrency: 1 }),
  )

// Rule 33: the identifier binding records, and the check of the key against it. Before migrating, a database without
// binding has nothing to compare. After migrating, binding must name this key.
export const boundId = (sql: SqlClient) => keyId(keyOf(sql))
export const checkBinding = (sql: SqlClient, when: "before" | "after") =>
  Effect.gen(function* () {
    if (
      when === "before" &&
      (yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'binding'`).length === 0
    ) {
      return
    }
    const rows = yield* sql<{ key_id: string }>`SELECT key_id FROM binding`
    if (rows.length !== 1 || rows[0]?.key_id !== boundId(sql)) {
      return yield* new EncryptionKeyMismatch()
    }
  })

// Server rule 23: a database belongs to the project whose canonical root first opened it. A recorded root refuses
// another, read before migrating and again after, so nothing is written for a refused open. A command that loads no
// project passes no root.
export const checkProject = (sql: SqlClient, root: string | undefined) =>
  Effect.gen(function* () {
    if (root === undefined) {
      return
    }
    if ((yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'binding'`).length === 0) {
      return
    }
    // A binding from before 0018 has no project_root column, so the row is read whole.
    const recorded = (yield* sql<Record<string, unknown>>`SELECT * FROM binding`)[0]?.project_root
    if (typeof recorded === "string" && recorded !== root) {
      return yield* new ProjectMismatch({ recorded })
    }
  })

// Audit finding 9: the first project records its root only once the command has loaded it. Of two first opens that
// race, the one whose transaction waited reads the other's root and refuses.
export const bindProject = (sql: SqlClient, root: string) =>
  sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`UPDATE binding SET project_root = ${root} WHERE project_root IS NULL`
      const [row] = yield* sql<{ project_root: string }>`SELECT project_root FROM binding`
      if (row !== undefined && row.project_root !== root) {
        return yield* new ProjectMismatch({ recorded: row.project_root })
      }
    }),
  )

/** @internal */
export type { InvalidSealedEnv, InvalidEncryptionKey, EncryptionKeyMismatch, ProjectMismatch }
