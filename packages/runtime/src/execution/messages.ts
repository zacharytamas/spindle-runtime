import type { AttachmentRef, Message, MessageUpdates } from "@standardagents/spec"
import { Effect, Predicate, Result } from "effect"
import { loadThreadSecrets, type Secrets } from "#runtime/execution/env.ts"
import type { History } from "#runtime/execution/history.ts"
import {
  type HookCall,
  HookFailed,
  type HookScope,
  NestedWriteLimit,
  NestedWriteTooDeep,
  observeHooks,
  TEXT_FIELDS,
  transformHooks,
  vetoHooks,
} from "#runtime/execution/hooks.ts"
import { mapStrings, redactor } from "#runtime/execution/redact.ts"
import { projectAttachment, safeMimeType, withoutFiles } from "#runtime/execution/tools.ts"
import { nowMicros } from "#runtime/store/database.ts"
import type { PendingFile } from "#runtime/store/FileStore.ts"
import { toFilePath } from "#runtime/store/file-path.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import type { NewMessage, WriteOrigin } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"

export interface WriteContext {
  readonly parent?: { readonly parent_id: string; readonly depth: number } | undefined
  readonly threadId: string
  readonly hooks: HookScope
  readonly secrets: Secrets
  // The hook call whose ThreadState writes, when a hook writes.
  readonly call: Pick<HookCall, "hook" | "position" | "depth"> | undefined
  // The history of the execution that writes, when an execution writes.
  readonly history: History | undefined
  readonly callerSeq?: number
  readonly origin: WriteOrigin
}

// A write from a hook is one level deeper than the write or the step that called the hook.
const depthOf = Effect.fnUntraced(function* (write: WriteContext) {
  const { call } = write
  if (call === undefined) return 0
  const limit = yield* NestedWriteLimit
  if (call.depth > limit) {
    const error = new NestedWriteTooDeep({ hook: call.hook, position: call.position, depth: call.depth, limit })
    // Every hook above this write sees only that its own write failed, so this is the one line that says why.
    yield* Effect.logWarning(error.message)
    return yield* error
  }
  return call.depth
})

// Hooks section 4.1: before_create_message sees the whole record that the store will hold, its id and time included.
const messageOf = (draft: NewMessage, id: string, created_at: number): Message => ({
  id,
  role: draft.role,
  content: draft.content ?? null,
  name: draft.name ?? null,
  tool_calls: draft.tool_calls ?? null,
  tool_call_id: draft.tool_call_id ?? null,
  tool_status: draft.tool_status ?? null,
  status: draft.status ?? null,
  attachments: draft.attachments ?? null,
  reasoning_content: draft.reasoning_content ?? null,
  reasoning_details: draft.reasoning_details ?? null,
  prompt: draft.prompt ?? null,
  created_at,
  parent_id: draft.parent_id ?? null,
  depth: draft.depth ?? 0,
  silent: draft.silent === true,
  metadata: draft.metadata ?? {},
  subagent_id: draft.subagent_id ?? null,
  subagent_relationship: null,
  subagent_name: null,
  subagent_title: null,
  subagent_description: null,
  subagent_status: null,
  subagent_blocking: null,
  subagent_thread_name: null,
  subagent_spawn_group_id: null,
})

const sameJson = (a: unknown, b: unknown) => {
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

const FIELDS = [...TEXT_FIELDS, "metadata", "attachments"] as const

// Threads section 2.3. error_code and error_data are the keys Spindle stores a tool result's error under, so they keep
// their names. A tool result's own error code is an identifier that the runtime and clients read back, so that one
// string keeps its value too. Everything else under either key is redacted.
export const redactMetadata = (metadata: Record<string, unknown>, redact: (text: string) => string, result = false) =>
  Object.fromEntries(
    Object.entries(metadata).map(([key, value]) =>
      result && key === "error_code" && typeof value === "string"
        ? [key, value]
        : [key === "error_code" || key === "error_data" ? key : redact(key), mapStrings(value, redact, redact)],
    ),
  )

const redactField = (
  field: (typeof FIELDS)[number],
  value: unknown,
  redact: (text: string) => string,
  result: boolean,
) => {
  if (field === "metadata") return Predicate.isObject(value) ? redactMetadata(value, redact, result) : value
  if (field === "attachments")
    return Array.isArray(value) ? value.flatMap((item) => projectAttachment(item, redact) ?? []) : value
  return typeof value === "string" ? redact(value) : value
}

interface WritePolicy {
  readonly onStored?: ((seq: number) => void) | undefined
  readonly fields?: ReadonlyArray<(typeof FIELDS)[number]>
  readonly keepErrorCode?: boolean
  readonly finish?: (message: Message) => Message
  readonly deliveredTo?: "a" | "b"
  readonly resultPrompt?: string
  readonly dequeue?: number
  readonly files?: ReadonlyArray<PendingFile>
  // Rule 25: references a queue row already stored, which a delivery carries without a second check.
  readonly stored?: ReadonlyArray<AttachmentRef>
}

// Rule 19: a path is never redacted, so a reference whose path holds a secret is not stored, and the text says so.
// A secret can span the content and the note, or the joined names, so the joined text is redacted as a whole. Recovery's
// repair of a tool message applies it too (fix round 1, blocker 2).
export const withoutSecretPaths = <M extends Pick<Message, "content" | "attachments">>(
  message: M,
  redact: (text: string) => string,
): M => {
  const refs = message.attachments ?? []
  const unsafe = refs.filter((ref) => redact(ref.path) !== ref.path)
  if (unsafe.length === 0) return message
  const kept = refs.filter((ref) => !unsafe.includes(ref))
  const note = `Spindle did not store the ${unsafe.length === 1 ? "attachment" : "attachments"} ${unsafe.map((ref) => ref.name).join(", ")}, because a stored path may not hold a secret value.`
  return {
    ...message,
    content: redact([message.content ?? "", note].filter((part) => part !== "").join("\n\n")),
    attachments: kept.length === 0 ? null : kept,
  }
}

const secretId = "returned an id that holds a secret value"

// Design note rule 24: a hook may name no subagent, or a child of the thread it writes to.
const subagentProblem = (threadId: string, next: Message, current: Message) =>
  next.subagent_id === current.subagent_id || next.subagent_id == null
    ? Effect.undefined
    : SubagentStore.use((store) => store.isChild(threadId, next.subagent_id ?? "")).pipe(
        Effect.map((child) => (child ? undefined : "returned a subagent_id that names no child of this thread")),
        Effect.orElseSucceed(() => "returned a subagent_id that Spindle could not check"),
      )

const prepareWrite = Effect.fnUntraced(function* <E>(
  write: WriteContext,
  draft: NewMessage,
  policy: WritePolicy,
  before: (...args: Parameters<typeof transformHooks<"before_create_message">>) => Effect.Effect<Message, E>,
  taken?: (id: string) => Effect.Effect<boolean>,
) {
  const store = yield* MessageStore
  const depth = yield* depthOf(write)
  const redact = redactor(write.secrets.values)
  // Rule 19: a hook sees a reference's name and description redacted, so a path it builds from them holds no secret.
  const attachments = draft.attachments?.flatMap((ref) => projectAttachment(ref, redact) ?? []) ?? null
  const original = messageOf({ ...draft, ...write.parent, attachments }, crypto.randomUUID(), yield* nowMicros)
  let owner: string | undefined
  const registry = yield* SubagentStore
  const check = Effect.fnUntraced(function* (next: Message, current: Message, hook: string) {
    const problem = yield* subagentProblem(write.threadId, next, current).pipe(
      Effect.provideService(SubagentStore, registry),
    )
    if (problem !== undefined) return problem
    if (next.id === current.id) return
    if (redact(next.id) !== next.id) return secretId
    if (taken && (yield* taken(next.id))) return "returned the id of a message that already exists"
    owner = hook
  })
  const returned = yield* before(write.hooks, "before_create_message", [], original, { depth, check })
  // Recheck 1 F1: a hook can rotate a transferred value, so the live set that redact reads learns the rows again.
  yield* loadThreadSecrets(write.threadId, write.secrets)
  // Rule 20: a reference whose canonical path names a pending file takes that path, the one the store holds, so the
  // secret check and a refusal retry read it too. Every other reference stays as the hook wrote it.
  const pending = new Set<string>(policy.files?.map((file) => file.path))
  const hooked = returned.attachments
    ? {
        ...returned,
        attachments: returned.attachments.map((ref) => {
          const path = Result.getOrElse(toFilePath(ref.path), () => ref.path)
          return pending.has(path) ? { ...ref, path } : ref
        }),
      }
    : returned
  const replacements: Record<string, unknown> = {}
  for (const field of FIELDS)
    if (field === "attachments" || policy.fields?.includes(field) || !sameJson(original[field], hooked[field]))
      replacements[field] = redactField(field, hooked[field], redact, policy.keepErrorCode === true)
  const redacted = { ...hooked, ...replacements }
  const message = withoutSecretPaths(policy.finish ? policy.finish(redacted) : redacted, redact)
  const unsafeId = hooked.id !== original.id && redact(hooked.id) !== hooked.id ? owner : undefined
  const typed = (policy.files ?? []).map((file) => ({ ...file, mimeType: safeMimeType(file.mimeType, redact) }))
  const insert = (id: string, stored: Message = message, files: ReadonlyArray<PendingFile> = typed) =>
    store.insertMessage(write.threadId, { ...stored, id }, write.origin, {
      callerSeq: write.callerSeq,
      dequeue: policy.dequeue,
      deliveredTo: policy.deliveredTo,
      resultPrompt: policy.resultPrompt,
      files,
      stored: policy.stored,
      mimeType: (mimeType) => safeMimeType(mimeType, redact),
    })
  const after = Effect.fnUntraced(function* (inserted: Parameters<History["inserted"]>[0]) {
    write.history?.inserted(inserted)
    yield* observeHooks(write.hooks, "after_create_message", [inserted.message], { depth })
    return inserted
  })
  return { original, message, unsafeId, insert, after, redact, files: typed }
})

export const injectMessage = Effect.fn("injectMessage")(function* (write: WriteContext, draft: NewMessage) {
  const { message, unsafeId, insert, after } = yield* prepareWrite(
    write,
    draft,
    { fields: ["content", "metadata"] },
    vetoHooks<"before_create_message">,
  )
  if (unsafeId !== undefined)
    return yield* new HookFailed({ hook: unsafeId, position: "before_create_message", problem: secretId })
  return yield* after(yield* insert(message.id))
})

export const commitMessage = Effect.fn("commitMessage")(function* (
  write: WriteContext,
  draft: NewMessage,
  policy: WritePolicy = {},
) {
  const store = yield* MessageStore
  const { original, message, unsafeId, insert, after, redact, files } = yield* prepareWrite(
    write,
    draft,
    policy,
    transformHooks<"before_create_message">,
    (id) => store.messageIdTaken(id).pipe(Effect.orDie),
  )
  let id = message.id
  if (unsafeId !== undefined) {
    yield* Effect.logWarning(`Hook ${unsafeId} (before_create_message) ${secretId}. Spindle kept the generated id.`)
    id = original.id
  }
  // Rules 20 and 21: a refusal rolls the insert back. A tool result is stored again as an error, without its new files
  // and the reference the store refused, until the store takes it. Each round drops a reference, and no hook runs
  // again. The note names what was dropped by its final reference's name, which is user text, so it is redacted. Any
  // other message fails with the refusal.
  const attempt = (id: string, stored: Message, pending: ReadonlyArray<PendingFile>): ReturnType<typeof insert> =>
    insert(id, stored, pending).pipe(
      Effect.catchTag("FileRefused", (error) => {
        const paths = new Set<string>(pending.map((file) => file.path))
        const dropped = new Map<string, string>()
        for (const ref of stored.attachments ?? [])
          if ((paths.has(ref.path) || ref.path === error.path) && !dropped.has(ref.path))
            dropped.set(ref.path, ref.name)
        if (stored.role !== "tool" || dropped.size === 0) return Effect.fail(error)
        const kept = { ...stored, attachments: (stored.attachments ?? []).filter((ref) => !dropped.has(ref.path)) }
        const reason = `the path ${JSON.stringify(error.path)} ${error.reason}`
        const noun = paths.has(error.path) || !dropped.has(error.path) ? "new file" : "attachment"
        const retry = withoutFiles({ message: kept, pending }, reason, [...dropped.values()], noun).message
        return attempt(id, { ...retry, content: redact(retry.content ?? "") }, [])
      }),
    )
  const insertOnce = (id: string) => attempt(id, message, files)
  // A nested write can take a checked id. Retry the insert once without replaying a hook's side effects.
  const storeMessage = insertOnce(id).pipe(
    Effect.catchTag("MessageIdTaken", (error) => {
      const fresh = crypto.randomUUID()
      return Effect.logWarning(
        `Message id ${JSON.stringify(redact(error.messageId))} was taken when Spindle stored the message, so Spindle stored it once under the id ${fresh}.`,
      ).pipe(Effect.andThen(insertOnce(fresh)))
    }),
  )
  const seq = policy.dequeue
  const onStored = seq === undefined ? policy.onStored : () => write.hooks.execution?.recordTaken(seq)
  const inserted = yield* onStored
    ? storeMessage.pipe(
        Effect.tap((row) => Effect.sync(() => onStored(row.seq))),
        Effect.uninterruptible,
      )
    : storeMessage
  return yield* after(inserted)
})

// Threads section 2.3: text that user code writes is redacted before it is stored, as tool output is.
const redactUpdates = (updates: Record<string, unknown>, redact: (text: string) => string) => ({
  ...updates,
  ...(typeof updates.content === "string" ? { content: redact(updates.content) } : {}),
  ...(Predicate.isObject(updates.metadata) ? { metadata: redactMetadata(updates.metadata, redact) } : {}),
})

// Hooks sections 4.3 and 4.4. A failed before_update_message hook refuses the update. The patch is redacted once,
// after the hooks.
export const updateMessage = Effect.fn("updateMessage")(function* (
  write: WriteContext,
  messageId: string,
  updates: MessageUpdates,
) {
  const store = yield* MessageStore
  const depth = yield* depthOf(write)
  const patch = yield* vetoHooks(write.hooks, "before_update_message", [messageId], { ...updates }, { depth })
  const redacted = redactUpdates(patch, redactor(write.secrets.values))
  const message = yield* store.updateMessage(write.threadId, messageId, redacted as MessageUpdates, write.origin)
  write.history?.updated(message)
  yield* observeHooks(write.hooks, "after_update_message", [message], { depth })
  return message
})
