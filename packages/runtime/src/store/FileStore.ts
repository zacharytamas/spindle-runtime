import type { AttachmentRef, FileRecord, FileStats, GrepResult, WriteFileOptions } from "@standardagents/spec"
import { Context, Effect, Equal, Option, Predicate, Result } from "effect"
import { Base64 } from "effect/encoding"
import { BeginTransaction } from "effect/sql/SqlClient"
import { redactor } from "#runtime/execution/redact.ts"
import { json, nowMicros, refuseHeld, unyielding } from "#runtime/store/database.ts"
import type { Database } from "#runtime/store/database.ts"
import { ancestors, byteLength, isWithin, limits, name, parent, root, toFilePath } from "#runtime/store/file-path.ts"
import type { FilePath } from "#runtime/store/file-path.ts"
import { FileRefused } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { fileColumns, stored, text, toFileRecord } from "#runtime/store/schema.ts"
import type { FileRow } from "#runtime/store/schema.ts"
import { classifiedAt } from "#runtime/store/SubagentStore.ts"

const MiB = 1024 * 1024
const chunkBytes = MiB
// Design note section 1: more new bytes than this in one transaction would hold the write lock for about a second.
export const transactionBytes = 256 * MiB
const directoryMime = "inode/directory"

interface FileWrite {
  readonly path: FilePath
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly options: WriteFileOptions | undefined
}

// Rule 19: a ToolAttachment, checked and decoded. Its path is its identity until the store writes it.
export interface PendingFile {
  readonly path: FilePath
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly name: string
  readonly width?: number
  readonly height?: number
}

const isCount = (value: unknown): value is number | undefined =>
  value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0)

// Rules 19 and 21: each field is read once, into a snapshot, and only the snapshot is checked. The decoded bytes are
// the file, so an attachment's own size is ignored. A value without a string name and string data is not a new file.
export const newFile = (
  value: unknown,
): Result.Result<PendingFile, { readonly name: string; readonly problem: string }> | undefined => {
  if (!Predicate.isObject(value)) {
    return undefined
  }
  const { name: fileName, mimeType, data, width, height } = value
  if (typeof fileName !== "string" || typeof data !== "string") {
    return undefined
  }
  const refused = (problem: string) => Result.fail({ name: fileName, problem })
  if (typeof mimeType !== "string") {
    return refused(`the new file ${fileName} has no string mimeType`)
  }
  if (!isCount(width) || !isCount(height)) {
    return refused(`the width and height of the new file ${fileName} are not whole numbers`)
  }
  const decoded = Base64.decode(data)
  if (Result.isFailure(decoded)) {
    return refused(`the data of the new file ${fileName} is not valid base64 (${decoded.failure.message})`)
  }
  return Result.succeed({
    path: `/attachments/${crypto.randomUUID()}` as FilePath,
    bytes: decoded.success,
    mimeType,
    name: fileName,
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
  })
}

// Rule 19: the reference starts with an empty id, which the store fills with the content id when it writes the file.
export const pendingRef = (file: PendingFile): AttachmentRef => ({
  type: "file",
  id: "",
  path: file.path,
  name: file.name,
  mimeType: file.mimeType,
  size: file.bytes.length,
  ...(file.width !== undefined && { width: file.width }),
  ...(file.height !== undefined && { height: file.height }),
})

const rootRow = (createdAt: number): FileRow => ({
  path: root,
  name: "",
  is_directory: 1,
  mime_type: directoryMime,
  size: 0,
  content_id: null,
  metadata: "{}",
  width: null,
  height: null,
  created_at: createdAt,
  updated_at: createdAt,
  move_id: null,
})

const directoryRow = (threadId: string, path: FilePath, now: number) => ({
  ...rootRow(now),
  thread_id: threadId,
  path,
  parent: parent(path),
  name: name(path),
})

// A file of n bytes has at least one chunk, so an empty file streams as one empty chunk.
const chunkCount = (size: number) => Math.max(1, Math.ceil(size / chunkBytes))

const refuse = (path: string, reason: string) => Effect.fail(new FileRefused({ path, reason }))

// Design note section 1: refused before a transaction takes the write lock, and before a byte is read.
export const tooLarge = (path: string, size: number) =>
  refuse(path, `holds ${size} bytes, over the 256 MiB that one transaction may write`)

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
// Decision D12: a crossing's bytes are checked as UTF-8 text. A secret is valid UTF-8, so it survives the decoding. R3:
// the stored bytes keep a leading U+FEFF, so the check keeps it too.
const lenient = new TextDecoder("utf-8", { ignoreBOM: true })

// Rule 16: lines end at \n and lose a trailing \r. A final \n does not start another line.
const matchingLines = (input: string, pattern: RegExp) => {
  const lines = input.split("\n")
  if (input.endsWith("\n")) {
    lines.pop()
  }
  const matches: GrepResult["matches"] = []
  for (const [index, raw] of lines.entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (pattern.test(line)) {
      matches.push({ line: index + 1, content: line })
    }
  }
  return matches
}

// The gates of design note section 4. The readEnv gate and the write fence differ only in what they refuse.
const gates = ({ sql, selectRun, fence }: Database) => {
  const guard = (threadId: string, origin: WriteOrigin) =>
    Effect.flatMap(selectRun(threadId), (row) =>
      Effect.flatMap(fence(threadId, row, origin), (refusal) => (refusal ? Effect.fail(refusal) : Effect.void)),
    )

  // Writes check the gate first and again as the last statement before commit, so an expired handle commits nothing.
  // Design note rule C36: after the gate, a crossing's paths and data are refused when one holds a value of the full set.
  // R2: the paths include each as the caller supplied it, beside its canonical form.
  const fenced = <A, E, R>(
    threadId: string,
    origin: WriteOrigin,
    held: () => readonly unknown[],
    body: Effect.Effect<A, E, R>,
  ) =>
    unyielding(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* guard(threadId, origin)
          yield* refuseHeld(sql, origin, Effect.sync(held))
          const result = yield* body
          yield* guard(threadId, origin)
          return result
        }),
      ),
    )

  // The readEnv gate in a deferred transaction: a terminated thread stays readable and a read takes no write lock.
  const readable = <A, E, R>(threadId: string, origin: WriteOrigin, body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const refusal = yield* fence(threadId, yield* selectRun(threadId), origin)
      if (refusal && refusal._tag !== "ThreadTerminated") {
        return yield* refusal
      }
      return yield* body
    }).pipe(sql.withTransaction, Effect.provideService(BeginTransaction, "BEGIN"), unyielding)
  return { fenced, readable }
}

// Row lookups that every group of methods shares, inside the transaction a gate opened.
const lookups = ({ sql, threadRows }: Database) => {
  const entry = (threadId: string, path: FilePath) =>
    path === root
      ? Effect.map(threadRows<{ created_at: number }>(threadId, "created_at"), ([thread]) =>
          thread === undefined ? undefined : rootRow(thread.created_at),
        )
      : Effect.map(
          sql<FileRow>`SELECT ${sql.literal(fileColumns)} FROM files WHERE thread_id = ${threadId} AND path = ${path}`,
          (rows) => rows[0],
        )

  const directory = (threadId: string, path: FilePath) =>
    Effect.filterOrFail(
      entry(threadId, path),
      (row) => row === undefined || row.is_directory === 1,
      () => new FileRefused({ path, reason: "is a file, not a directory" }),
    )

  // Section 4 rule 2: missing parents are created. A file in the way refuses the write.
  const ensureParents = (threadId: string, path: FilePath, now: number) =>
    Effect.gen(function* () {
      const chain = ancestors(path)
      if (chain.length === 0) {
        return
      }
      const found = yield* sql<{ path: string; is_directory: 0 | 1 }>`SELECT path, is_directory FROM files
        WHERE thread_id = ${threadId} AND path IN ${sql.in(chain)}`
      const kinds = new Map(found.map((row) => [row.path, row.is_directory]))
      for (const at of chain) {
        const kind = kinds.get(at)
        if (kind === 0) {
          return yield* refuse(at, "is a file, not a directory, so nothing can be stored below it")
        }
        if (kind === undefined) {
          yield* sql`INSERT INTO files ${sql.insert(directoryRow(threadId, at, now))}`
        }
      }
    })

  // Storage rule 1: chunks whose content id no row in any thread names are deleted in the same transaction.
  const dropContent = (contentId: string | null) =>
    contentId === null
      ? Effect.void
      : sql`DELETE FROM file_chunks WHERE content_id = ${contentId}
          AND NOT EXISTS (SELECT 1 FROM files WHERE content_id = ${contentId})`
  return { entry, directory, ensureParents, dropContent }
}

type FileQueries = Pick<Database, "sql"> & ReturnType<typeof gates> & ReturnType<typeof lookups>

// Writes one file inside the caller's transaction. The caller holds the fence and the byte limit. Outside a
// transaction a failure would leave its directories and chunks behind, so that call is a defect.
const pendingWriter =
  ({ sql, entry, ensureParents, dropContent }: Pick<FileQueries, "sql" | "entry" | "ensureParents" | "dropContent">) =>
  (threadId: string, file: FileWrite) =>
    Effect.gen(function* () {
      if (Option.isNone(yield* Effect.serviceOption(sql.transactionService))) {
        return yield* Effect.die("writePending runs only inside a transaction")
      }
      const { path, bytes, options } = file
      const metadata = yield* json("the file metadata", options?.metadata ?? {})
      const now = yield* nowMicros
      const existing = yield* entry(threadId, path)
      if (existing?.is_directory === 1) {
        return yield* refuse(path, "is a directory, so a file cannot be written there")
      }
      yield* ensureParents(threadId, path, now)
      const contentId = crypto.randomUUID()
      // node:sqlite before Node 26 binds a byte array over a zero-length ArrayBuffer as NULL, so an empty file's one
      // chunk is a SQL literal.
      if (bytes.length === 0) {
        yield* sql`INSERT INTO file_chunks (content_id, idx, data) VALUES (${contentId}, 0, X'')`
      }
      for (let idx = 0; idx * chunkBytes < bytes.length; idx++) {
        const data = bytes.subarray(idx * chunkBytes, (idx + 1) * chunkBytes)
        yield* sql`INSERT INTO file_chunks ${sql.insert({ content_id: contentId, idx, data })}`
      }
      const row = {
        ...directoryRow(threadId, path, now),
        is_directory: 0,
        mime_type: stored(file.mimeType),
        size: bytes.length,
        content_id: contentId,
        metadata,
        width: options?.width ?? null,
        height: options?.height ?? null,
      }
      const [written] = yield* sql<FileRow>`INSERT INTO files ${sql.insert(row)}
        ON CONFLICT (thread_id, path) DO UPDATE SET mime_type = excluded.mime_type, size = excluded.size,
          content_id = excluded.content_id, metadata = excluded.metadata, width = excluded.width,
          height = excluded.height, updated_at = excluded.updated_at
        RETURNING ${sql.literal(fileColumns)}`
      if (written === undefined) {
        return yield* Effect.die("The file insert returned no row")
      }
      yield* dropContent(existing?.content_id ?? null)
      return { record: toFileRecord(written), contentId }
    })

// A MIME type that holds a secret is replaced whole, because readers parse it as a media type and "[redacted]" is not one.
export const safeMimeType = (mimeType: string, redact: (text: string) => string) =>
  redact(mimeType) === mimeType ? mimeType : "application/octet-stream"

// Rule 19: a path is never redacted, so the store keeps no reference whose path holds a secret, and the text says so. A
// secret can span the content and the note, or the joined names, so the joined text is redacted as a whole.
const noteSecretPaths = (content: string | null, names: readonly string[], redact: (text: string) => string) => {
  if (names.length === 0) {
    return content
  }
  const note = `Spindle did not store the ${names.length === 1 ? "attachment" : "attachments"} ${names.join(", ")}, because a stored path may not hold a secret value.`
  return redact([content ?? "", note].filter((part) => part !== "").join("\n\n"))
}

// What the writer brings to the check of its references.
export interface RefWriter {
  // F2: the writer's live secret set. It checks every path the store keeps and redacts every fact taken from a row.
  readonly redact: (text: string) => string
  // Rule 25: references already stored on the row that the write carries, such as a queued message's. Each exempts at
  // most one identical reference (fix rule F3).
  readonly stored?: readonly AttachmentRef[] | undefined
}

// Rules 19, 20 and 25 and fix rules F2 and F3, in the caller's transaction. This is the one place that decides what a
// message's references store, for a message, a queue entry, and recovery's repair (fix rule F4). A reference the write carries unchanged keeps its stored form. Every other reference takes its canonical
// path. A reference whose kept path, or written path, holds a secret is dropped, and its name is returned. Only a
// pending file that a kept reference names is written. Every other new reference must name a file in the thread's
// tree. Each new reference takes the facts of its file, redacted, and the writer's name and description stay.
const checkedRefs = (db: Database) => {
  const queries = lookups(db)
  const write = pendingWriter({ sql: db.sql, ...queries })
  const existing = (threadId: string, ref: AttachmentRef, path: FilePath, redact: (text: string) => string) =>
    Effect.gen(function* () {
      const row = yield* queries.entry(threadId, path)
      if (row === undefined) {
        return yield* refuse(ref.path, "does not exist, so a message cannot attach it")
      }
      if (row.is_directory === 1) {
        return yield* refuse(ref.path, "is a directory, so a message cannot attach it")
      }
      const { mimeType, size, width, height } = toFileRecord(row)
      return {
        type: "file",
        id: row.content_id ?? "",
        path,
        name: ref.name,
        mimeType: safeMimeType(mimeType, redact),
        size,
        ...(width !== undefined && { width }),
        ...(height !== undefined && { height }),
      } satisfies AttachmentRef
    })
  return (
    threadId: string,
    refs: readonly AttachmentRef[],
    pending: readonly PendingFile[],
    { stored: storedRefs = [], redact }: RefWriter,
  ) =>
    Effect.gen(function* () {
      const holdsSecret = (path: string) => redact(path) !== path
      // A carried reference has no canonical path to take, and a new one whose path is malformed is refused below.
      const planned: { readonly ref: AttachmentRef; readonly carried: boolean; readonly path?: FilePath }[] = []
      const dropped: string[] = []
      // Fix rule F3: each stored reference exempts at most one identical reference, so a copy of it is new.
      const unclaimed = [...storedRefs]
      for (const ref of refs) {
        const claimed = unclaimed.findIndex((prior) => Equal.equals(prior, ref))
        const carried = claimed !== -1
        if (carried) {
          unclaimed.splice(claimed, 1)
        }
        const path = carried ? undefined : Result.getOrUndefined(toFilePath(ref.path))
        if (holdsSecret(ref.path) || (path !== undefined && holdsSecret(path))) {
          dropped.push(ref.name)
        } else {
          planned.push({ ref, carried, ...(path !== undefined && { path }) })
        }
      }
      const named = new Set<string>(planned.map(({ ref, path }) => path ?? ref.path))
      const kept = pending.filter((file) => named.has(file.path))
      const total = kept.reduce((sum, file) => sum + file.bytes.length, 0)
      if (total > transactionBytes) {
        return yield* refuse(
          "/attachments",
          `would receive ${total} bytes of new files, over the 256 MiB that one transaction may write`,
        )
      }
      const written = new Map<string, AttachmentRef>()
      for (const file of kept) {
        const options = {
          ...(file.width !== undefined && { width: file.width }),
          ...(file.height !== undefined && { height: file.height }),
        }
        const { record, contentId } = yield* write(threadId, {
          path: file.path,
          bytes: file.bytes,
          mimeType: file.mimeType,
          options,
        })
        written.set(file.path, { ...pendingRef(file), mimeType: safeMimeType(record.mimeType, redact), id: contentId })
      }
      const checked: AttachmentRef[] = []
      for (const { ref, carried, path } of planned) {
        if (carried) {
          checked.push(ref)
          continue
        }
        if (path === undefined) {
          return yield* refuse(ref.path, "is not a well-formed file path")
        }
        const facts = written.get(path) ?? (yield* existing(threadId, ref, path, redact))
        checked.push({
          ...facts,
          name: ref.name,
          ...(ref.description !== undefined && { description: ref.description }),
        })
      }
      return { refs: checked, dropped }
    })
}

// The text and references a message keeps: the checked references, and rule 19's note for any that were dropped.
// Fix rule F5: the writer's set joins every value the thread classifies when the write commits, so a writer whose set
// is stale checks and redacts with what another writer classified since.
export const pendingFiles = (db: Database) => {
  const check = checkedRefs(db)
  return (
    threadId: string,
    message: { readonly content: string | null; readonly attachments: readonly AttachmentRef[] },
    pending: readonly PendingFile[],
    writer: RefWriter,
  ) =>
    Effect.gen(function* () {
      const classified = redactor(yield* classifiedAt(db.sql, threadId, { values: new Set(), names: new Set() }))
      const redact = (value: string) => classified(writer.redact(value))
      const { refs, dropped } = yield* check(threadId, message.attachments, pending, { ...writer, redact })
      return {
        content: noteSecretPaths(message.content, dropped, redact),
        attachments: refs.length === 0 ? null : refs,
      }
    })
}

// moveFile: the rows below the source move with it, in the caller's transaction.
const mover =
  ({ sql, entry, ensureParents }: FileQueries) =>
  (threadId: string, source: FilePath, destination: FilePath) =>
    Effect.gen(function* () {
      const moved = yield* entry(threadId, source)
      if (moved === undefined) {
        return yield* refuse(source, "does not exist, so it cannot be moved")
      }
      if (isWithin(destination, source)) {
        return yield* refuse(destination, `is ${source} itself or below it, so ${source} cannot move there`)
      }
      if ((yield* entry(threadId, destination)) !== undefined) {
        return yield* refuse(destination, "already exists, and moveFile does not overwrite")
      }
      // An indexed range on the (thread_id, path) key: '0' is the code point after '/', so the range holds exactly the
      // paths that start with source/.
      const below = sql`thread_id = ${threadId} AND path > ${source} || '/' AND path < ${source} || '0'`
      const [longest] = yield* sql<{ bytes: number }>`SELECT max(length(CAST(path AS BLOB))) AS bytes FROM files
        WHERE ${below} OR (thread_id = ${threadId} AND path = ${source})`
      const rewritten = (longest?.bytes ?? 0) - byteLength(source) + byteLength(destination)
      if (rewritten > limits.pathBytes) {
        return yield* refuse(
          destination,
          `would make a moved path ${rewritten} UTF-8 bytes long, over ${limits.pathBytes}`,
        )
      }
      yield* ensureParents(threadId, destination, yield* nowMicros)
      const moveId = crypto.randomUUID()
      yield* sql`UPDATE files SET path = ${destination} || substr(path, length(${source}) + 1),
          parent = ${destination} || substr(parent, length(${source}) + 1), move_id = ${moveId}
        WHERE ${below}`
      const [record] = yield* sql<FileRow>`UPDATE files
        SET path = ${destination}, parent = ${parent(destination)}, name = ${name(destination)}, move_id = ${moveId}
        WHERE thread_id = ${threadId} AND path = ${source} RETURNING ${sql.literal(fileColumns)}`
      if (record === undefined) {
        return yield* Effect.die("The moved file returned no row")
      }
      return toFileRecord(record)
    })

const fileWrites = (q: FileQueries) => {
  const { sql, fenced, directory, ensureParents } = q
  const writePending = pendingWriter(q)
  return {
    writeFile: Effect.fn("FileStore.writeFile")(function* (
      threadId: string,
      path: FilePath,
      bytes: Uint8Array,
      mimeType: string,
      options: WriteFileOptions | undefined,
      origin: WriteOrigin,
      supplied: readonly string[] = [],
    ) {
      if (bytes.length > transactionBytes) {
        return yield* tooLarge(path, bytes.length)
      }
      const { record } = yield* fenced(
        threadId,
        origin,
        () => [...supplied, path, stored(mimeType), options?.metadata, lenient.decode(bytes)],
        writePending(threadId, { path, bytes, mimeType, options }),
      )
      return record
    }),

    mkdirFile: Effect.fn("FileStore.mkdirFile")(function* (
      threadId: string,
      path: FilePath,
      origin: WriteOrigin,
      supplied: readonly string[] = [],
    ) {
      return yield* fenced(
        threadId,
        origin,
        () => [...supplied, path],
        Effect.gen(function* () {
          const existing = yield* directory(threadId, path)
          if (existing !== undefined) {
            return toFileRecord(existing)
          }
          const now = yield* nowMicros
          yield* ensureParents(threadId, path, now)
          const row = directoryRow(threadId, path, now)
          yield* sql`INSERT INTO files ${sql.insert(row)}`
          return toFileRecord(row)
        }),
      )
    }),
  }
}

const fileRemovals = (q: FileQueries) => {
  const { sql, fenced, entry, directory, dropContent } = q
  const move = mover(q)
  return {
    unlinkFile: Effect.fn("FileStore.unlinkFile")(function* (
      threadId: string,
      path: FilePath,
      origin: WriteOrigin,
      supplied: readonly string[] = [],
    ) {
      yield* fenced(
        threadId,
        origin,
        () => [...supplied, path],
        Effect.gen(function* () {
          const existing = yield* entry(threadId, path)
          if (existing === undefined) {
            return
          }
          if (existing.is_directory === 1) {
            return yield* refuse(path, "is a directory, so use rmdirFile")
          }
          yield* sql`DELETE FROM files WHERE thread_id = ${threadId} AND path = ${path}`
          yield* dropContent(existing.content_id)
        }),
      )
    }),

    rmdirFile: Effect.fn("FileStore.rmdirFile")(function* (
      threadId: string,
      path: FilePath,
      origin: WriteOrigin,
      supplied: readonly string[] = [],
    ) {
      yield* fenced(
        threadId,
        origin,
        () => [...supplied, path],
        Effect.gen(function* () {
          // Path rule 3: the root always exists. move refuses the root already, as every destination is at or below it.
          if (path === root) {
            return yield* refuse(path, "is the root directory, which cannot be removed")
          }
          if ((yield* directory(threadId, path)) === undefined) {
            return
          }
          const [child] = yield* sql`SELECT 1 FROM files WHERE thread_id = ${threadId} AND parent = ${path} LIMIT 1`
          if (child !== undefined) {
            return yield* refuse(path, "is a directory that is not empty")
          }
          yield* sql`DELETE FROM files WHERE thread_id = ${threadId} AND path = ${path}`
        }),
      )
    }),

    moveFile: Effect.fn("FileStore.moveFile")(function* (
      threadId: string,
      source: FilePath,
      destination: FilePath,
      origin: WriteOrigin,
      supplied: readonly string[] = [],
    ) {
      // Rule C36: each path that the move rewrote below its destination is an identifier too.
      const moved = sql<{ path: string }>`SELECT path FROM files
        WHERE thread_id = ${threadId} AND path > ${destination} || '/' AND path < ${destination} || '0'`
      return yield* fenced(
        threadId,
        origin,
        () => [...supplied, source, destination],
        Effect.tap(move(threadId, source, destination), () =>
          refuseHeld(
            sql,
            origin,
            Effect.map(moved, (rows) => rows.map((row) => row.path)),
          ),
        ),
      )
    }),
  }
}

// Rule 24: a reference built from a stored file's record. A missing path or a directory is refused by its path.
const storedRef = (path: FilePath, row: FileRow | undefined) => {
  if (row === undefined) {
    return refuse(path, "does not exist, so it cannot be attached")
  }
  if (row.is_directory === 1 || row.content_id === null) {
    return refuse(path, "is a directory, so it cannot be attached")
  }
  const { name: fileName, mimeType, size, width, height } = toFileRecord(row)
  return Effect.succeed({
    type: "file",
    id: row.content_id,
    path,
    name: fileName,
    mimeType,
    size,
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
  } satisfies AttachmentRef)
}

const fileReads = ({ sql, readable, entry, directory }: FileQueries) => {
  const bytesOf = (contentId: string | null, size: number) =>
    Effect.map(
      sql<{ data: Uint8Array }>`SELECT data FROM file_chunks WHERE content_id = ${contentId} ORDER BY idx`,
      (rows) => {
        const bytes = new Uint8Array(size)
        let at = 0
        for (const { data } of rows) {
          bytes.set(data, at)
          at += data.length
        }
        return bytes.buffer
      },
    )

  return {
    statFile: (threadId: string, path: FilePath, origin: WriteOrigin) =>
      readable(
        threadId,
        origin,
        Effect.map(entry(threadId, path), (row): FileRecord | null => (row === undefined ? null : toFileRecord(row))),
      ),

    readFile: (threadId: string, path: FilePath, origin: WriteOrigin) =>
      readable(
        threadId,
        origin,
        Effect.gen(function* () {
          const row = yield* entry(threadId, path)
          if (row === undefined) {
            return null
          }
          if (row.is_directory === 1) {
            return yield* refuse(path, "is a directory, so it has no bytes to read")
          }
          return yield* bytesOf(row.content_id, row.size)
        }),
      ),

    attachmentRef: (threadId: string, path: FilePath, origin: WriteOrigin) =>
      readable(
        threadId,
        origin,
        Effect.flatMap(entry(threadId, path), (row) => storedRef(path, row)),
      ),

    readdirFile: (threadId: string, path: FilePath, origin: WriteOrigin) =>
      readable(
        threadId,
        origin,
        Effect.gen(function* () {
          if ((yield* directory(threadId, path)) === undefined) {
            return []
          }
          const rows = yield* sql<FileRow>`SELECT ${sql.literal(fileColumns)} FROM files
            WHERE thread_id = ${threadId} AND parent = ${path} ORDER BY name`
          return rows.map(toFileRecord)
        }),
      ),
  }
}

// Design note rule 26: the formats that chat completions vision endpoints share, and the sizes an endpoint accepts.
const imageTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"]
const imageFileBytes = 5 * MiB
export const requestImageBytes = 20 * MiB

// One image reference that passed rule 26's tests on the reference itself.
export interface ImageSlot {
  readonly path: FilePath
  readonly id: string
}

export interface StoredImage {
  readonly mediaType: string
  readonly size: number
  // Absent when the newer pairs spent the request budget first, so the bytes were never read.
  readonly bytes?: Uint8Array
}

// A path holds no NUL, so the key names one pair.
export const slotKey = ({ path, id }: ImageSlot) => `${path}\u0000${id}`

const imageReads = ({ sql, readable }: FileQueries) => ({
  // Rule 30: one statement over the distinct pairs, newest first, bound as one JSON array. A pair is kept while its path
  // still holds its content id, its record has one of the four types and 1 byte to 5 MiB, and the kept pairs up to it
  // hold at most 20 MiB. Only a kept pair joins its chunks. The result maps the slotKey of each pair that passes the file
  // tests to its record, with bytes only when it fits the budget, so the caller can tell the budget from a failed test.
  imageBytes: (threadId: string, slots: readonly ImageSlot[], origin: WriteOrigin) => {
    const distinct = new Map(slots.map((slot) => [slotKey(slot), slot]))
    const keys = [...distinct.keys()]
    const pairs = JSON.stringify([...distinct.values()].map(({ path, id }) => [path, id]))
    return readable(
      threadId,
      origin,
      Effect.map(
        sql<{ ord: number; mime_type: string; size: number; spent: number; data: Uint8Array | null }>`WITH pairs AS (
            SELECT key AS ord, json_extract(value, '$[0]') AS path, json_extract(value, '$[1]') AS content_id
            FROM json_each(${pairs})
          ), kept AS (
            SELECT p.ord, f.content_id, f.mime_type, f.size,
              sum(f.size) OVER (ORDER BY p.ord ROWS UNBOUNDED PRECEDING) AS running
            FROM pairs AS p JOIN files AS f
              ON f.thread_id = ${threadId} AND f.path = p.path AND f.content_id = p.content_id
            WHERE f.is_directory = 0 AND f.mime_type IN ${sql.in(imageTypes)}
              AND f.size BETWEEN 1 AND ${imageFileBytes}
          )
          SELECT k.ord, k.mime_type, k.size, k.running > ${requestImageBytes} AS spent, c.data FROM kept AS k
          LEFT JOIN file_chunks AS c ON c.content_id = k.content_id AND k.running <= ${requestImageBytes}
          ORDER BY k.ord, c.idx`,
        (rows) => {
          const images = new Map<string, StoredImage>()
          let at = 0
          for (const { ord, mime_type, size, spent, data } of rows) {
            const key = keys[ord] ?? ""
            if (spent) {
              images.set(key, { mediaType: mime_type, size })
            }
            if (spent || data === null) {
              continue
            }
            let bytes = images.get(key)?.bytes
            if (bytes === undefined) {
              bytes = new Uint8Array(size)
              images.set(key, { mediaType: mime_type, size, bytes })
              at = 0
            }
            bytes.set(data, at)
            at += data.length
          }
          return images as ReadonlyMap<string, StoredImage>
        },
      ),
    )
  },
})

const fileStreams = ({ sql, readable, entry }: FileQueries) => ({
  // Rule 10: a stream opens on one content id and reads one chunk per step while the path still holds it. Client API
  // design note rule 20: the same read gives the file's MIME type, so a response's type and bytes are one file's.
  openStream: (threadId: string, path: FilePath, origin: WriteOrigin) =>
    readable(
      threadId,
      origin,
      Effect.flatMap(entry(threadId, path), (row) => {
        if (row === undefined) {
          return Effect.succeed(null)
        }
        if (row.is_directory === 1 || row.content_id === null) {
          return refuse(path, "is a directory, so it has no bytes to read")
        }
        return Effect.succeed({
          contentId: row.content_id,
          moveId: row.move_id,
          totalChunks: chunkCount(row.size),
          mimeType: text(row.mime_type),
        })
      }),
    ),

  // A move keeps the content id and copies share it, so the move id tells the opened row from one moved here since.
  readChunk: (
    threadId: string,
    path: FilePath,
    opened: { readonly contentId: string; readonly moveId: string | null },
    index: number,
    origin: WriteOrigin,
  ) =>
    readable(
      threadId,
      origin,
      Effect.gen(function* () {
        const [current] = yield* sql<{
          content_id: string | null
          move_id: string | null
        }>`SELECT content_id, move_id FROM files WHERE thread_id = ${threadId} AND path = ${path}`
        const [chunk] = yield* sql<{ data: Uint8Array }>`SELECT data FROM file_chunks
          WHERE content_id = ${opened.contentId} AND idx = ${index}`
        if (current?.content_id !== opened.contentId || current.move_id !== opened.moveId || chunk === undefined) {
          return yield* refuse(path, "changed while it was being read")
        }
        return chunk.data
      }),
    ),
})

const fileSearches = ({ sql, readable }: FileQueries) => ({
  findFiles: (threadId: string, matcher: RegExp, origin: WriteOrigin) =>
    readable(
      threadId,
      origin,
      Effect.map(
        sql<{
          path: string
        }>`SELECT path FROM files WHERE thread_id = ${threadId} AND is_directory = 0 ORDER BY path`,
        (rows) => rows.map((row) => row.path).filter((path) => matcher.test(path)),
      ),
    ),

  grepFiles: (threadId: string, pattern: RegExp, origin: WriteOrigin) =>
    readable(
      threadId,
      origin,
      Effect.map(
        sql<{ path: string; data: Uint8Array }>`SELECT f.path, c.data FROM files AS f
          JOIN file_chunks AS c ON c.content_id = f.content_id
          WHERE f.thread_id = ${threadId} AND f.is_directory = 0 ORDER BY f.path, c.idx`,
        (rows) => {
          const texts = new Map<string, Uint8Array[]>()
          for (const { path, data } of rows) {
            texts.set(path, [...(texts.get(path) ?? []), data])
          }
          const results: GrepResult[] = []
          for (const [path, chunks] of texts) {
            const content = decoded(chunks)
            const matches = content === undefined ? [] : matchingLines(content, pattern)
            if (matches.length > 0) {
              results.push({ path, matches })
            }
          }
          return results
        },
      ),
    ),

  getFileStats: (threadId: string, origin: WriteOrigin) =>
    readable(
      threadId,
      origin,
      Effect.map(
        sql<FileStats>`SELECT coalesce(sum(is_directory = 0), 0) AS fileCount,
            coalesce(sum(is_directory), 0) AS directoryCount, coalesce(sum(size), 0) AS totalSize
          FROM files WHERE thread_id = ${threadId}`,
        (rows) => rows[0] ?? { fileCount: 0, directoryCount: 0, totalSize: 0 },
      ),
    ),
})

export const makeFileStore = (db: Database) => {
  const queries: FileQueries = { sql: db.sql, ...gates(db), ...lookups(db) }
  return {
    ...fileWrites(queries),
    ...fileRemovals(queries),
    ...fileReads(queries),
    ...imageReads(queries),
    ...fileStreams(queries),
    ...fileSearches(queries),
  }
}

// Rule 16 skips a file whose bytes are not UTF-8.
const decoded = (chunks: readonly Uint8Array[]) => {
  try {
    return chunks.map((chunk, index) => utf8.decode(chunk, { stream: index < chunks.length - 1 })).join("")
  } catch {
    return undefined
  }
}

export class FileStore extends Context.Service<FileStore, ReturnType<typeof makeFileStore>>()("spindle/FileStore") {}
