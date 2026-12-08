import { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { FilePath } from "#runtime/store/file-path.ts"
import { FileRefused } from "#runtime/store/model.ts"
import { fileColumns } from "#runtime/store/schema.ts"
import type { FileRow } from "#runtime/store/schema.ts"

// Design note section 11: the SQL of a file that crosses to another thread. Each statement runs in its caller's
// transaction, which holds the crossing's fences.
const ATTACHMENTS = "/attachments"

// The source row a crossing reads its display fields from, in the writer's tree (decision D3).
export const sourceFile = (sql: SqlClient, threadId: string, path: FilePath) =>
  Effect.map(
    sql<FileRow>`SELECT ${sql.literal(fileColumns)} FROM files WHERE thread_id = ${threadId} AND path = ${path}`,
    (rows) => rows[0]
  )

const attachmentsRow = (sql: SqlClient, threadId: string) =>
  Effect.map(
    sql<{
      is_directory: 0 | 1
    }>`SELECT is_directory FROM files WHERE thread_id = ${threadId} AND path = ${ATTACHMENTS}`,
    (rows) => rows[0]
  )

// Design note rule C43 and U7: a read that tells whether a regular file holds /attachments, so nothing can be copied.
export const attachmentsOccupied = (sql: SqlClient, threadId: string) =>
  Effect.map(attachmentsRow(sql, threadId), (found) =>
    found?.is_directory === 0
      ? new FileRefused({ path: ATTACHMENTS, reason: "is a file, not a directory, so nothing can be copied below it" })
      : undefined
  )

// R3: the first copy into a thread creates its /attachments row, so a listing shows the file. A regular file at that
// path refuses the copy.
export const ensureAttachmentsDir = (sql: SqlClient, threadId: string, now: number) =>
  Effect.gen(function* ensureAttachmentsDir() {
    const occupied = yield* attachmentsOccupied(sql, threadId)
    if (occupied) {
      return yield* occupied
    }
    if ((yield* attachmentsRow(sql, threadId)) !== undefined) {
      return
    }
    yield* sql`INSERT INTO files ${sql.insert({
      thread_id: threadId,
      path: ATTACHMENTS,
      parent: "/",
      name: "attachments",
      is_directory: 1,
      mime_type: "inode/directory",
      size: 0,
      content_id: null,
      metadata: "{}",
      width: null,
      height: null,
      created_at: now,
      updated_at: now,
    })}`
  })

// Rules 51 and 52 and R3: one regular-file row at /attachments/<uuid> that names the source's content, so no chunk is
// written. Its name is the UUID, and its bytes, size and dimensions are the source row's. One statement checks the
// version a reference names and copies, so no row means the source is missing, a directory, or another version.
export const copyFile = (
  sql: SqlClient,
  from: { readonly threadId: string; readonly path: FilePath; readonly contentId?: string | undefined },
  to: { readonly threadId: string; readonly mimeType: string; readonly metadata: string },
  now: number
) =>
  Effect.gen(function* copyFile() {
    const name = crypto.randomUUID()
    const version = from.contentId === undefined ? sql.literal("") : sql`AND content_id = ${from.contentId}`
    const [row] = yield* sql<FileRow>`INSERT INTO files (thread_id, path, parent, name, is_directory, mime_type, size,
        content_id, metadata, width, height, created_at, updated_at)
      SELECT ${to.threadId}, ${`${ATTACHMENTS}/${name}`}, ${ATTACHMENTS}, ${name}, 0, ${to.mimeType}, size, content_id,
        ${to.metadata}, width, height, ${now}, ${now}
      FROM files WHERE thread_id = ${from.threadId} AND path = ${from.path} AND is_directory = 0 ${version}
      RETURNING ${sql.literal(fileColumns)}`
    return row
  })
