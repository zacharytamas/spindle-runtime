import type { AttachmentRef, QueueMessageInput, ToolResult } from "@standardagents/spec"
import { Data, Effect, Equal, Predicate, Result } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { attachmentFields, plainFields } from "#runtime/execution/admission.ts"
import type { Provenance, Writer } from "#runtime/execution/admission.ts"
import type { Authority } from "#runtime/execution/authority.ts"
import { mapStrings, redactor } from "#runtime/execution/redact.ts"
import type { AdmissionError, RelayedControl } from "#runtime/execution/thread-state.ts"
import { projectAttachment } from "#runtime/execution/tools.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { attachmentsOccupied, copyFile, ensureAttachmentsDir, sourceFile } from "#runtime/store/copies.ts"
import { nowMicros } from "#runtime/store/database.ts"
import { toFilePath } from "#runtime/store/file-path.ts"
import type { FilePath } from "#runtime/store/file-path.ts"
import { safeMimeType } from "#runtime/store/FileStore.ts"
import type { QueuedMessage, ValueNotJson } from "#runtime/store/model.ts"
import type { Admitted } from "#runtime/store/RunStore.ts"
import { isAttachmentRef, text, toFileRecord } from "#runtime/store/schema.ts"
import type { FileRow } from "#runtime/store/schema.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { classifiedAt } from "#runtime/store/SubagentStore.ts"
import type { ChildSecrets } from "#runtime/store/SubagentStore.ts"

// Design note section 11: the one rule for a file that crosses to another thread. Every crossing resolves its whole
// list in the writer's tree, then copies it into the target inside the crossing's own transaction and fences.

// What a crossing's write names. The source is the writer, whose tree supplies the bytes and checks the version
// (decision D3). The secrets are the writer's live set and the names it declares secret (decision D2).
export interface Crossing {
  readonly source: string
  readonly items: readonly unknown[]
  readonly secrets: ChildSecrets
}

// An admission's crossing builds its message with the set its copies are sanitized with (fix round 1, blocker 1).
export interface MessageCrossing extends Crossing {
  readonly message: (redact: (text: string) => string, refs?: readonly AttachmentRef[]) => QueuedMessage
}

// Rule 53 and decision D1: outside a close, an item that cannot be copied fails the write, which copies nothing.
export class AttachmentRefused extends Data.TaggedError("AttachmentRefused")<{ readonly problem: string }> {
  override get message() {
    return `Spindle copied none of the attachments, because ${this.problem}.`
  }
}

interface Named {
  readonly label: string
  readonly path: FilePath
  // An AttachmentRef names one version of its path (rule 51). A path names what the path holds when the write runs.
  readonly version?: string | undefined
  readonly name?: string | undefined
  readonly description?: string | undefined
}

interface Problem {
  readonly label: string
  readonly reason: string
}
type Redact = (text: string) => string
type Resolved = Named & { readonly row: FileRow }

const pathOf = (label: string, given: string, ref?: AttachmentRef): Result.Result<Named, Problem> => {
  const path = toFilePath(given)
  if (Result.isFailure(path)) {
    return Result.fail({ label, reason: "is not a well-formed file path" })
  }
  return Result.succeed({ label, path: path.success, version: ref?.id, name: ref?.name, description: ref?.description })
}

// Decision D1: only a path or an AttachmentRef crosses. Inline bytes and anything else are named and refused. An item
// that carries data is inline even when it also reads as a valid ref, so the check comes first (fix round 1, blocker 4).
const namedOf = (item: unknown): Result.Result<Named, Problem> => {
  if (typeof item === "string") {
    return pathOf(item, item)
  }
  if (Predicate.isObject(item) && item.data !== undefined) {
    return Result.fail({
      label: typeof item.name === "string" ? item.name : "new file data",
      reason: "is new file data, and only a path or a file reference can cross to another thread",
    })
  }
  if (isAttachmentRef(item)) {
    return pathOf(item.path, item.path, item)
  }
  return Result.fail({ label: "an attachment", reason: "is neither a path nor a file reference" })
}

const labelOf = (item: unknown) => Result.match(namedOf(item), { onFailure: (p) => p.label, onSuccess: (n) => n.label })

// Fix round 1, S10: a returned item crosses back only as a versioned AttachmentRef. A bare path names no version.
const returnedOf = (item: unknown): Result.Result<Named, Problem> =>
  typeof item === "string"
    ? Result.fail({ label: item, reason: "is a path, and only a file reference can be copied back" })
    : namedOf(item)

// Rules 51 and 53: a missing path, a directory, or a reference to a version the path no longer holds.
const resolve = (sql: SqlClient, source: string, item: unknown, read = namedOf) =>
  Effect.gen(function* () {
    const named = read(item)
    if (Result.isFailure(named)) {
      return Result.fail(named.failure)
    }
    const { label, path, version } = named.success
    const problem = (reason: string): Result.Result<Resolved, Problem> => Result.fail({ label, reason })
    const row = yield* sourceFile(sql, source, path)
    if (row === undefined) {
      return problem("does not exist")
    }
    if (row.is_directory === 1 || row.content_id === null) {
      return problem("is a directory")
    }
    if (version !== undefined && row.content_id !== version) {
      return problem("no longer holds the version that its reference names")
    }
    return Result.succeed({ ...named.success, row })
  })

// Rule 52 and decision D2: the copy's media type and metadata, sanitized before they are written.
const sanitized = (row: FileRow, redact: (text: string) => string) => ({
  mimeType: safeMimeType(text(row.mime_type), redact),
  metadata: JSON.stringify(mapStrings(JSON.parse(row.metadata), redact, redact)),
})

// R3: the target-local reference. Its facts are the copy's row, and its display name and description stay, sanitized.
const refOf = (named: Resolved, copied: FileRow, redact: (text: string) => string) => {
  const { path, mimeType, size, width, height } = toFileRecord(copied)
  return {
    type: "file",
    id: copied.content_id ?? "",
    path,
    name: redact(named.name ?? named.row.name),
    mimeType,
    size,
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    ...(named.description !== undefined && { description: redact(named.description) }),
  } satisfies AttachmentRef
}

// Decision D2: a crossing redacts with the writer's live set and every value it classifies when the write commits, by
// type or by a declared name, which covers a child's secret going up (rule 43).
const committed = (sql: SqlClient, { source, secrets }: Crossing) =>
  Effect.map(classifiedAt(sql, source, secrets), redactor)

// Resolve every item before writing. A refused create still checks the references but has no target to copy into.
const prepareCopies = (sql: SqlClient, { source, items }: Crossing, redact: Redact) =>
  Effect.gen(function* () {
    const refused = ({ label, reason }: Problem) => new AttachmentRefused({ problem: `${redact(label)} ${reason}` })
    const resolved: Resolved[] = []
    for (const item of items) {
      const found = yield* resolve(sql, source, item)
      if (Result.isFailure(found)) {
        return yield* refused(found.failure)
      }
      resolved.push(found.success)
    }
    return (target: string) =>
      Effect.gen(function* () {
        const now = yield* nowMicros
        const occupied = yield* ensureAttachmentsDir(sql, target, now).pipe(
          Effect.as(undefined),
          Effect.catchTag("FileRefused", Effect.succeed),
        )
        if (occupied) {
          return yield* refused({ label: occupied.path, reason: `in the receiving thread ${occupied.reason}` })
        }
        const refs: AttachmentRef[] = []
        for (const named of resolved) {
          const from = { threadId: source, path: named.path, contentId: named.version }
          const copied = yield* copyFile(sql, from, { threadId: target, ...sanitized(named.row, redact) }, now)
          if (copied === undefined) {
            return yield* refused({ label: named.label, reason: "changed while it was copied" })
          }
          refs.push(refOf(named, copied, redact))
        }
        return refs
      })
  })

// The items an attachments value names: none, one path, or a list of paths and references.
export const itemsOf = (value: unknown): readonly unknown[] => {
  if (Predicate.isNullish(value)) {
    return []
  }
  return Array.isArray(value) ? value : [value]
}

const copiedRefs = (sql: SqlClient, crossing: Crossing, target: string, redact: Redact) =>
  Effect.flatMap(prepareCopies(sql, crossing, redact), (copy) => copy(target))

export const crossedMessage = (sql: SqlClient, message: QueueMessageInput, crossing: Crossing) =>
  Effect.gen(function* () {
    if (crossing.items.length === 0) {
      return () => Effect.succeed(message)
    }
    const copy = yield* prepareCopies(sql, crossing, yield* committed(sql, crossing))
    return (target: string) => Effect.map(copy(target), (attachments) => ({ ...message, attachments }))
  })

// Rule 50: subagent_message and a relayed queueMessage. The message and its copies are sanitized with one set, read when
// the admission's transaction commits, and the store checks the copies' references with that set too (fix rule F2).
export const crossedEntry = (sql: SqlClient, { entry, files, crossing, redact }: Admitted, target: string) =>
  entry.kind !== "message" || crossing === undefined
    ? Effect.succeed({ entry, files, redact })
    : Effect.gen(function* () {
        const writer = yield* committed(sql, crossing)
        const refs = crossing.items.length === 0 ? [] : yield* copiedRefs(sql, crossing, target, writer)
        return { entry: { ...entry, message: crossing.message(writer, refs) }, files, redact: writer }
      })

// Rule 39 and R1: inside a close a refusal degrades. Nothing is copied, and the close's text names every attachment.
export interface CloseFiles {
  readonly refs: readonly AttachmentRef[]
  readonly note: string
}
export const noFiles: CloseFiles = { refs: [], note: "" }
export const closeFiles = (sql: SqlClient, crossing: Crossing, target: string) =>
  Effect.gen(function* () {
    const redact = yield* committed(sql, crossing)
    return yield* copiedRefs(sql, crossing, target, redact).pipe(
      Effect.map((refs): CloseFiles => ({ refs, note: "" })),
      Effect.catchTag("AttachmentRefused", ({ problem }) => {
        const labels = crossing.items.map((item) => redact(labelOf(item)))
        return Effect.succeed({
          refs: [],
          note: `\n\nSpindle did not copy ${labels.join(", ")}, because ${problem}.`,
        })
      }),
    )
  })

// Decision D3 and design note rule C20: the writer is the code that holds the handle, whose tree supplies the paths.
export const writerOf = (authority: Authority): Writer => ({
  source: authority.writer.threadId,
  names: authority.writer.names,
})

// Design note rule C37: each reference of a returned result whose version the target's tree still holds is copied into
// the receiver's /attachments. Every other item is dropped and named, because the tool has already acted. Fix round 2,
// T9: receive runs before the first copy, so only a return with a file to copy requires a writable receiver.
const returnedFiles = <E>(
  sql: SqlClient,
  source: string,
  receiver: string,
  items: readonly unknown[],
  redact: Redact,
  receive: Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const dropped: string[] = []
    const drop = ({ label, reason }: Problem) => dropped.push(`${redact(label)} ${reason}`)
    const resolved: Resolved[] = []
    for (const item of items) {
      const found = yield* resolve(sql, source, item, returnedOf)
      if (Result.isFailure(found)) {
        drop(found.failure)
      } else {
        resolved.push(found.success)
      }
    }
    const refs: AttachmentRef[] = []
    if (resolved.length === 0) {
      return { refs, dropped }
    }
    // Rule C43 and U7: the reads decide what can be copied before the receiver must be writable.
    const occupied = yield* attachmentsOccupied(sql, receiver)
    if (occupied) {
      for (const named of resolved) {
        drop({ label: named.label, reason: `could not be copied, because ${occupied.path} ${occupied.reason}` })
      }
      return { refs, dropped }
    }
    yield* receive
    const now = yield* nowMicros
    // The read above ran in this transaction, so the directory cannot be occupied now.
    yield* Effect.orDie(ensureAttachmentsDir(sql, receiver, now))
    for (const named of resolved) {
      const from = { threadId: source, path: named.path, contentId: named.version }
      const copied = yield* copyFile(sql, from, { threadId: receiver, ...sanitized(named.row, redact) }, now)
      if (copied === undefined) {
        drop({ label: named.label, reason: "changed while it was copied" })
      } else {
        refs.push(refOf(named, copied, redact))
      }
    }
    return { refs, dropped }
  })

// Fix round 1, S9: what the caller sees is redacted last. Every string and key of a result, except its status and its
// attachments, is redacted with the full set once its text is final. Fix round 2, T8: so is every display field of each
// attachment. A copied reference keeps its version and its path in the receiver's tree.
export const redactedResult = (result: ToolResult, full: ReadonlySet<string>): ToolResult => {
  const redact = redactor(full)
  const { status, attachments, ...rest } = result
  const redacted = mapStrings(rest, redact, redact) as Omit<ToolResult, "status" | "attachments">
  const shown = attachments?.flatMap((ref) => projectAttachment(ref, redact) ?? [])
  return { status, ...redacted, ...(shown !== undefined && { attachments: shown }) }
}

// Design note rule C37: a direct run's attachments cross as returnedFiles says. The result keeps its status, and its
// text gains one note that names each dropped item before the whole result is redacted with the full set at return.
export const crossedResult = <E = never>(
  sql: SqlClient,
  result: ToolResult,
  source: string,
  receiver: string,
  full: ReadonlySet<string>,
  receive: Effect.Effect<void, E> = Effect.void,
) =>
  Effect.gen(function* () {
    const { attachments, ...rest } = result
    if (attachments === undefined) {
      return redactedResult(rest, full)
    }
    const { refs, dropped } = yield* returnedFiles(sql, source, receiver, attachments, redactor(full), receive)
    const note = dropped.length === 0 ? "" : `\n\nSpindle did not copy ${dropped.join("; ")}.`
    const assembled = { ...rest, ...(note !== "" && { result: `${rest.result ?? ""}${note}` }) }
    return { ...redactedResult(assembled, full), ...(refs.length > 0 && { attachments: refs }) } satisfies ToolResult
  })

// R2: a create copies the files its caller named, apart from the redacted arguments that the child's schema and the
// child see. The schema's output must keep the selector as the schema saw it, or the create is refused. A selector the
// caller supplied must reach that output, because two absent values do not show it unchanged (fix round 1, blocker 3).
// Equal compares an object's keys in any order, so a schema that only reorders a ref's fields keeps it. The refusal is
// fixed text, because the property may be a value the caller classifies after any redaction ran (fix round 2).
export const createSelector = (
  property: string | undefined,
  raw: Readonly<Record<string, unknown>>,
  seen: Readonly<Record<string, unknown>>,
  validated: Readonly<Record<string, unknown>>,
): Result.Result<readonly unknown[], string> => {
  if (property === undefined) {
    return Result.succeed([])
  }
  const dropped = raw[property] !== undefined && validated[property] === undefined
  if (dropped || !Equal.equals(validated[property], seen[property])) {
    return Result.fail(
      "The requiredSchema of the child changed the attachment selector, so Spindle cannot tell which files to copy and created nothing.",
    )
  }
  return Result.succeed(itemsOf(raw[property]))
}

// A relayed queueMessage, moved here from thread-state.ts. Its fields are read once (narrow recheck finding 2), its
// attachments travel as the writer named them, and the admission copies them in its own transaction (rule 50).
export const relayedMessage = (
  input: unknown,
  authority: Authority,
  relayed: RelayedControl,
  provenance: (
    metadata: unknown,
  ) => Result.Result<{ readonly metadata?: Record<string, unknown>; readonly provenance: Provenance }, ValueNotJson>,
): Effect.Effect<void, AdmissionError, Registry | Stores> => {
  if (!Predicate.isObject(input)) {
    return relayed.queueMessage(input)
  }
  const fields = plainFields(input, ["role", "content", "silent", "metadata", "attachments"], authority.secrets)
  if (Result.isFailure(fields)) {
    return Effect.fail(fields.failure)
  }
  const { role, content, silent, metadata, attachments } = fields.success
  const tags = provenance(metadata)
  if (Result.isFailure(tags)) {
    return Effect.fail(tags.failure)
  }
  const { provenance: given, ...tagged } = tags.success
  // Rule C36: each attachment is taken in the call too, as a snapshot of its fields.
  const taken = Array.isArray(attachments)
    ? Array.from({ length: attachments.length }, (_, index) => attachmentFields(attachments[index]))
    : attachments
  const message = {
    role,
    content,
    ...(silent !== undefined && { silent }),
    ...tagged,
    ...(taken !== undefined && { attachments: taken }),
  }
  return relayed.queueMessage(message, given, true)
}
