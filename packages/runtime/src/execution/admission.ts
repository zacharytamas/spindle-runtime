import type { AttachmentRef, QueueMessageInput } from "@standardagents/spec"
import { Data, Effect, Predicate, Result } from "effect"
import { redactMetadata } from "#runtime/execution/messages.ts"
import { holdsSecret, isPlain, redactor } from "#runtime/execution/redact.ts"
import { projectAttachment, QueueRefused, REF_FIELDS } from "#runtime/execution/tools.ts"
import { toFilePath } from "#runtime/store/file-path.ts"
import { newFile, pendingRef, safeMimeType } from "#runtime/store/FileStore.ts"
import type { PendingFile } from "#runtime/store/FileStore.ts"
import { toPlainObject } from "#runtime/store/json.ts"
import type { NotJson } from "#runtime/store/json.ts"
import { SecretInValue, ValueNotJson } from "#runtime/store/model.ts"
import type { ClientMessage, QueuedMessage, QueueEntry } from "#runtime/store/model.ts"
import type { Admitted } from "#runtime/store/RunStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

export class SecretInArguments extends Data.TaggedError("SecretInArguments") {
  override get message() {
    return "queueTool arguments contain a secret"
  }
}

// Rules 23 and 44: the runtime's own account of where a message from code came from. It never comes from input.
export interface Provenance {
  readonly subagent_id?: string
  readonly forwarded_from?: string
}

// Rule 50 and decision D2: the writer of a message that crosses to another thread. Its tree supplies the attachments,
// and its live set with the rows it classifies at commit, by type or by these declared names, redacts the message.
export interface Writer {
  readonly source: string
  readonly names: ReadonlySet<string>
  // Rule C36 and R2: a relayed member's attachment selectors are identifiers, which its transaction refuses when one holds
  // a value of the full set. A lifecycle call's selectors stay labels, redacted as rule 50 says.
  readonly identifiers?: boolean | undefined
}

// What a caller asks the queue to hold. Who wrote a message is the caller's trusted fact, never read from the payload.
// Client API design note rule 23: a client send keeps its text as typed in any of the three roles, reserves the id its
// 202 returns, and carries the new files that its admission's transaction stores.
export interface ClientAdmission {
  readonly kind: "message"
  readonly author: "client"
  readonly role: ClientMessage["role"]
  readonly content: string
  readonly messageId: string
  readonly files: ReadonlyArray<PendingFile>
}

export type Admission =
  | { readonly kind: "message"; readonly author: "human"; readonly message: QueueMessageInput }
  | ClientAdmission
  | {
      readonly kind: "message"
      readonly author: "code"
      readonly input: unknown
      readonly provenance?: Provenance | undefined
      readonly crossing?: Writer | undefined
    }
  | {
      readonly kind: "tool"
      readonly target: { readonly qualifiedName: string; readonly kind: "tool" | "prompt" | "agent" | "lifecycle" }
      readonly args: unknown
      readonly side: "a" | "b" | null
      // A crossing's tool name as the caller gave it, an identifier that its transaction checks (rule C36, R2).
      readonly toolName?: string | undefined
    }
  | { readonly kind: "agent"; readonly agentName: string }

const isRecord = (value: unknown) => Predicate.isObject(value) && isPlain(value)

// Review finding 10: an encoding error names a path and what it found there, both read from user data, so the field,
// the path, and the finding are redacted with the live set before the error leaves.
export const notJson = (field: string, found: NotJson, secrets: ReadonlySet<string>) => {
  const redact = redactor(secrets)
  return new ValueNotJson({ field: redact(field), path: redact(found.path), found: redact(found.found) })
}

// Recheck finding 10: a relayed message's metadata, read once into plain data before its provenance is added. A getter's
// error leaves as the admission's own redacted error.
export const plainMetadata = (metadata: object, secrets: ReadonlySet<string>) =>
  Result.mapError(toPlainObject(metadata), (found) => notJson("queued metadata", found, secrets))

// Narrow recheck finding 2: a relayed message's own fields are read once, and a getter's error leaves redacted.
export const plainFields = (input: object, keys: readonly string[], secrets: ReadonlySet<string>) => {
  const fields: Record<string, unknown> = {}
  for (const key of keys) {
    try {
      fields[key] = Reflect.get(input, key)
    } catch (error) {
      const found = `a property that threw ${describeCause(error, "a value that has no string form")}`
      return Result.fail(notJson("queued message", { path: `$.${key}`, found }, secrets))
    }
  }
  return Result.succeed(fields)
}

// Rule 23: each attachment is read once into a snapshot of its reference fields and its data.
export const attachmentFields = (item: unknown) =>
  Predicate.isObject(item) ? Object.fromEntries([...REF_FIELDS, "data"].map((key) => [key, item[key]])) : item

// Only the snapshot decides between a reference and a new file.
const attachmentsOf = (attachments: readonly unknown[], redact: (text: string) => string) => {
  const refs: AttachmentRef[] = []
  const pending: PendingFile[] = []
  for (const snapshot of attachments) {
    const ref = projectAttachment(snapshot, redact)
    const file = ref ? undefined : newFile(snapshot)
    if (ref) {
      refs.push(ref)
    } else if (file === undefined) {
      return "takes attachments that are file references or new files"
    } else if (Result.isFailure(file)) {
      return redact(`cannot store ${file.failure.problem}`)
    } else {
      const typed = { ...file.success, mimeType: safeMimeType(file.success.mimeType, redact) }
      pending.push(typed)
      refs.push({ ...pendingRef(typed), name: redact(typed.name) })
    }
  }
  return { refs, pending }
}

const queueRefused = (problem: string) => new QueueRefused({ message: `queueMessage ${problem}` })

// Messages section 4: a message from code is user code's text. Each field is read once into inert data here, and the
// returned policy redacts that data with the live set when the queue's transaction runs it (rule C9, review finding 1), or
// with the full set that the transaction read for a crossing (rule C36).
// A create's first entry, which commits in the create's own transaction, applies it too (rule 17).
const codeSnapshot = (input: unknown, secrets: ReadonlySet<string>) =>
  Effect.gen(function* () {
    if (!Predicate.isObject(input)) {
      return yield* queueRefused("takes an object with a role and content")
    }
    const { role, content, silent, metadata, attachments = [] } = input as Record<string, unknown>
    if (role !== "user" && role !== "assistant") {
      return yield* queueRefused("takes the role user or assistant")
    }
    if (typeof content !== "string") {
      return yield* queueRefused("takes content that is a string")
    }
    if (silent !== undefined && typeof silent !== "boolean") {
      return yield* queueRefused("takes silent as a boolean")
    }
    if (metadata !== undefined && !isRecord(metadata)) {
      return yield* queueRefused("takes metadata as an object")
    }
    if (!Array.isArray(attachments)) {
      return yield* queueRefused("takes attachments as an array")
    }
    const plain = metadata === undefined ? Result.succeed(undefined) : toPlainObject(metadata)
    if (Result.isFailure(plain)) {
      return yield* notJson("queued metadata", plain.failure, secrets)
    }
    const items = Array.from({ length: attachments.length }, (_, index) => attachmentFields(attachments[index]))
    const snapshot: CodeSnapshot = { role, content, silent, metadata: plain.success }
    return { snapshot, items }
  })

export const codeMessage = (input: unknown, secrets: ReadonlySet<string>, provenance: Provenance = {}) =>
  Effect.map(
    codeSnapshot(input, secrets),
    ({ snapshot, items }) =>
      (full?: ReadonlySet<string>) =>
        codePolicy(snapshot, items, full ?? secrets, provenance, undefined),
  )

// A crossing's attachments stay as the writer named them, and the queue's transaction copies them from its tree (rule
// 50). Rule C36 and R2: a relayed member's selectors are identifiers, refused there before any is resolved.
const crossingMessage = (
  input: unknown,
  secrets: ReadonlySet<string>,
  provenance: Provenance = {},
  crossing?: Writer,
) =>
  Effect.map(
    codeSnapshot(input, secrets),
    ({ snapshot, items }) =>
      (full?: ReadonlySet<string>) =>
        full !== undefined && crossing?.identifiers === true && holdsSecret(full, undefined, ...selectors(items))
          ? Effect.fail(new SecretInValue())
          : codePolicy(snapshot, items, full ?? secrets, provenance, crossing),
  )

// The selectors of a relayed message's attachments in the writer's tree, each path as given and in its canonical form.
// An item that carries data selects nothing, and the crossing refuses it as inline (decision D1).
const selectors = (items: readonly unknown[]) =>
  items.flatMap((item) => {
    let given: unknown
    if (typeof item === "string") {
      given = item
    } else if (Predicate.isObject(item) && item.data === undefined) {
      given = item.path
    }
    if (typeof given !== "string") {
      return []
    }
    const canonical = toFilePath(given)
    return Result.isSuccess(canonical) ? [given, canonical.success] : [given]
  })

interface CodeSnapshot {
  readonly role: "user" | "assistant"
  readonly content: string
  readonly silent: boolean | undefined
  readonly metadata: Record<string, unknown> | undefined
}

// Review R6: a caller's key that the provenance names is dropped, the rest is redacted, and the provenance is written
// after, so a live set that holds a key or the reference cannot redact it.
const messageOf =
  ({ role, content, silent, metadata }: CodeSnapshot, provenance: Provenance) =>
  (redact: (text: string) => string, refs: readonly AttachmentRef[] = []): QueuedMessage => {
    const trusted = Object.entries(provenance).filter(
      (field): field is [string, string] => typeof field[1] === "string",
    )
    const kept = metadata && Object.entries(metadata).filter(([key]) => !Object.hasOwn(provenance, key))
    const merged =
      kept === undefined && trusted.length === 0
        ? undefined
        : { ...redactMetadata(Object.fromEntries(kept ?? []), redact), ...Object.fromEntries(trusted) }
    return {
      role,
      content: redact(content),
      ...(silent === undefined ? {} : { silent }),
      ...(merged === undefined ? {} : { metadata: merged }),
      ...(refs.length === 0 ? {} : { attachments: [...refs] }),
      ...(provenance.subagent_id === undefined ? {} : { subagent_id: provenance.subagent_id }),
    }
  }

// A crossing's message is built again with the set its copies are sanitized with when the queue's transaction commits
// (fix round 1, blocker 1), so the entry here only holds the live set's version.
const codePolicy = (
  snapshot: CodeSnapshot,
  attachments: readonly unknown[],
  secrets: ReadonlySet<string>,
  provenance: Provenance,
  writer: Writer | undefined,
): Effect.Effect<Admitted & { readonly entry: Extract<QueueEntry, { messageId?: undefined }> }, QueueRefused> => {
  const redact = redactor(secrets)
  const message = messageOf(snapshot, provenance)
  if (writer !== undefined) {
    const { source, names } = writer
    const crossing = { source, items: attachments, secrets: { values: secrets, names }, message }
    return Effect.succeed({ entry: { kind: "message", message: message(redact) }, files: [], crossing, redact })
  }
  const files = attachmentsOf(attachments, redact)
  if (typeof files === "string") {
    return Effect.fail(queueRefused(files))
  }
  return Effect.succeed({
    entry: { kind: "message", message: message(redact, files.refs) },
    files: files.pending,
    redact,
  })
}

// Ownership decision 10 of the M1-6 round: queued tool arguments are data the tool acts on, so a secret refuses them.
// The arguments are read once here, and the returned policy checks that data when the queue's transaction runs it.
const toolEntry = (admission: Extract<Admission, { kind: "tool" }>, secrets: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const plain = toPlainObject(admission.args === undefined ? {} : admission.args)
    if (Result.isFailure(plain)) {
      return yield* notJson("queued arguments", plain.failure, secrets)
    }
    const args = plain.success
    const { target, side, toolName = target.qualifiedName } = admission
    const entry = { kind: "tool", toolName: target.qualifiedName, toolKind: target.kind, args, side } as const
    // Rule C36 and R2: only a crossing's transaction reads a full set. It checks the name as given and as resolved first.
    return (full?: ReadonlySet<string>): Effect.Effect<Admitted, SecretInArguments | SecretInValue> => {
      if (full !== undefined && holdsSecret(full, undefined, toolName, target.qualifiedName)) {
        return Effect.fail(new SecretInValue())
      }
      const set = full ?? secrets
      return holdsSecret(set, args)
        ? Effect.fail(new SecretInArguments())
        : Effect.succeed({ entry, files: [], redact: redactor(set) })
    }
  })

// Rule 23: the files' references start empty, and the queue's transaction fills them as it writes the files.
const clientPolicy =
  ({ role, content, messageId, files }: ClientAdmission, secrets: ReadonlySet<string>) =>
  () => {
    const attachments = files.map(pendingRef)
    const message = { role, content, ...(attachments.length > 0 && { attachments }) }
    return Effect.succeed({ entry: { kind: "message", message, messageId } as const, files, redact: redactor(secrets) })
  }

// A policy reads only inert data and the live set, so the queue's transaction can run it. A crossing's transaction
// passes the full set it read (rule C36).
type Policy = (full?: ReadonlySet<string>) => Effect.Effect<Admitted, QueueRefused | SecretInArguments | SecretInValue>

// Design note rule C9: one policy per entry kind, at the admission boundary. The effect reads the payload once into
// inert data. The policy it returns reads only that data and the live set, and the queue's transaction runs it, so a
// value the set learns before the commit is applied (review finding 1). A human's message keeps its text, because a
// canonical human message keeps what the person typed. An agent entry holds only a qualified name the registry resolved.
export const admissionPolicy = (
  admission: Admission,
  secrets: ReadonlySet<string>,
): Effect.Effect<Policy, QueueRefused | ValueNotJson> => {
  if (admission.kind === "tool") {
    return toolEntry(admission, secrets)
  }
  if (admission.kind === "message" && admission.author === "code") {
    return crossingMessage(admission.input, secrets, admission.provenance, admission.crossing)
  }
  if (admission.kind === "message" && admission.author === "client") {
    return Effect.succeed(clientPolicy(admission, secrets))
  }
  const entry: QueueEntry =
    admission.kind === "agent"
      ? { kind: "agent", agentName: admission.agentName }
      : { kind: "message", message: admission.message }
  // Fix rule F2: a human's text stays as typed, but what the store takes from a file row is redacted with the live set.
  return Effect.succeed(() => Effect.succeed({ entry, files: [], redact: redactor(secrets) }))
}
