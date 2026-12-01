import type { AttachmentRef, QueueMessageInput } from "@standardagents/spec"
import { Data, Effect, Predicate, Result } from "effect"
import { redactMetadata } from "#runtime/execution/messages.ts"
import { isPlain, mapStrings, redactor, secretPatterns } from "#runtime/execution/redact.ts"
import { projectAttachment, QueueRefused, REF_FIELDS, safeMimeType } from "#runtime/execution/tools.ts"
import { newFile, type PendingFile, pendingRef } from "#runtime/store/FileStore.ts"
import { toJson } from "#runtime/store/json.ts"
import { type QueuedMessage, type QueueEntry, ValueNotJson } from "#runtime/store/model.ts"
import { someIndex } from "#runtime/untrusted.ts"

export class SecretInArguments extends Data.TaggedError("SecretInArguments") {
  override get message() {
    return "queueTool arguments contain a secret"
  }
}

export class SecretInValue extends Data.TaggedError("SecretInValue") {
  override get message() {
    return "setValue through a handle on another thread holds a secret of the caller, so Spindle wrote nothing"
  }
}

// True when any of the texts, or any string or key inside the plain value, contains a value of the set.
const holdsSecret = (secrets: ReadonlySet<string>, plain: unknown, ...texts: ReadonlyArray<string>) => {
  const patterns = secretPatterns(secrets)
  if (!patterns.length) return false
  let found = false
  const check = (text: string) => {
    if (!found && someIndex(patterns, (pattern) => text.includes(pattern))) found = true
    return text
  }
  for (const text of texts) check(text)
  mapStrings(plain, check, check)
  return found
}

// What a caller asks the queue to hold. Who wrote a message is the caller's trusted fact, never read from the payload.
export type Admission =
  | { readonly kind: "message"; readonly author: "human"; readonly message: QueueMessageInput }
  | { readonly kind: "message"; readonly author: "code"; readonly input: unknown; readonly subagentId?: string }
  | {
      readonly kind: "tool"
      readonly target: { readonly qualifiedName: string; readonly kind: "tool" | "prompt" | "agent" | "lifecycle" }
      readonly args: unknown
      readonly side: "a" | "b" | null
    }
  | { readonly kind: "agent"; readonly agentName: string }

const isRecord = (value: unknown) => Predicate.isObject(value) && isPlain(value)

// Rule 23: each attachment is read once into a snapshot, which alone decides between a reference and a new file.
const attachmentsOf = (attachments: ReadonlyArray<unknown>, redact: (text: string) => string) => {
  const refs: AttachmentRef[] = []
  const pending: PendingFile[] = []
  for (const item of attachments) {
    const snapshot = Predicate.isObject(item)
      ? Object.fromEntries([...REF_FIELDS, "data"].map((key) => [key, item[key]]))
      : item
    const ref = projectAttachment(snapshot, redact)
    const file = ref ? undefined : newFile(snapshot)
    if (ref) refs.push(ref)
    else if (file === undefined) return "takes attachments that are file references or new files"
    else if (Result.isFailure(file)) return redact(`cannot store ${file.failure.problem}`)
    else {
      const typed = { ...file.success, mimeType: safeMimeType(file.success.mimeType, redact) }
      pending.push(typed)
      refs.push({ ...pendingRef(typed), name: redact(typed.name) })
    }
  }
  return { refs, pending }
}

// Messages section 4: a message from code is user code's text, so it is redacted with the source's live set before the
// queue stores it. Each field is read once, and only the snapshot is checked and stored. A create's first entry, which
// commits in the create's own transaction, applies it too (design note rule 17, review finding 2).
export const codeMessage = (input: unknown, secrets: ReadonlySet<string>, subagentId: string | undefined) =>
  Effect.gen(function* () {
    const refuse = (problem: string) => new QueueRefused({ message: `queueMessage ${problem}` })
    if (!Predicate.isObject(input)) return yield* refuse("takes an object with a role and content")
    const { role, content, silent, metadata, attachments = [] } = input as Record<string, unknown>
    if (role !== "user" && role !== "assistant") return yield* refuse("takes the role user or assistant")
    if (typeof content !== "string") return yield* refuse("takes content that is a string")
    if (silent !== undefined && typeof silent !== "boolean") return yield* refuse("takes silent as a boolean")
    if (metadata !== undefined && !isRecord(metadata)) return yield* refuse("takes metadata as an object")
    if (!Array.isArray(attachments)) return yield* refuse("takes attachments as an array")
    const encoded = metadata === undefined ? undefined : toJson(metadata)
    if (typeof encoded === "object") return yield* new ValueNotJson({ field: "queued metadata", ...encoded })
    const redact = redactor(secrets)
    const files = attachmentsOf(attachments, redact)
    if (typeof files === "string") return yield* refuse(files)
    const message: QueuedMessage = {
      role,
      content: redact(content),
      ...(silent === undefined ? {} : { silent }),
      ...(encoded === undefined ? {} : { metadata: redactMetadata(JSON.parse(encoded), redact) }),
      ...(files.refs.length === 0 ? {} : { attachments: files.refs }),
      ...(subagentId === undefined ? {} : { subagent_id: subagentId }),
    }
    return { entry: { kind: "message", message } satisfies QueueEntry, files: files.pending }
  })

// Ownership decision 10 of the M1-6 round: queued tool arguments are data the tool acts on, so a secret refuses them.
const toolEntry = (admission: Extract<Admission, { kind: "tool" }>, secrets: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const encoded = toJson(admission.args === undefined ? {} : admission.args)
    if (typeof encoded !== "string") return yield* new ValueNotJson({ field: "queued arguments", ...encoded })
    const args: Record<string, unknown> = JSON.parse(encoded)
    if (holdsSecret(secrets, args)) return yield* new SecretInArguments()
    const { target, side } = admission
    const entry = { kind: "tool", toolName: target.qualifiedName, toolKind: target.kind, args, side } as const
    return { entry: entry satisfies QueueEntry, files: [] as ReadonlyArray<PendingFile> }
  })

// Design note rule C9: one policy per entry kind, applied at the admission boundary to what the queue row stores. A
// human's message keeps its text, because a canonical human message keeps what the person typed. An agent entry holds
// only a qualified name that the registry resolved.
export const admissionPolicy = (admission: Admission, secrets: ReadonlySet<string>) => {
  if (admission.kind === "tool") return toolEntry(admission, secrets)
  if (admission.kind === "agent")
    return Effect.succeed({
      entry: { kind: "agent", agentName: admission.agentName } satisfies QueueEntry,
      files: [] as ReadonlyArray<PendingFile>,
    })
  if (admission.author === "human")
    return Effect.succeed({
      entry: { kind: "message", message: admission.message } satisfies QueueEntry,
      files: [] as ReadonlyArray<PendingFile>,
    })
  return codeMessage(admission.input, secrets, admission.subagentId)
}

// Design note rule C17: a value written to another thread's key-value store is encoded once, and the key and every
// string and key of the encoding are checked against the source's live set. A value with a secret is refused, not
// redacted, because code reads it back as data. Null and undefined delete the key. Review finding 8: the key is
// checked first, because an encoding error names it, and the error's path and finding are redacted, because a nested
// key or a thrown message can hold a secret.
export const relayedValue = (key: string, value: unknown, secrets: ReadonlySet<string>) =>
  Effect.gen(function* () {
    if (holdsSecret(secrets, undefined, key)) return yield* new SecretInValue()
    if (value == null) return null
    const encoded = toJson(value)
    if (typeof encoded !== "string") {
      const redact = redactor(secrets)
      const field = `the value of key ${JSON.stringify(key)}`
      return yield* new ValueNotJson({ field, path: redact(encoded.path), found: redact(encoded.found) })
    }
    const plain: unknown = JSON.parse(encoded)
    if (holdsSecret(secrets, plain)) return yield* new SecretInValue()
    return plain
  })
