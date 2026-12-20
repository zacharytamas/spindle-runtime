import type { AttachmentRef, Message, MessageUpdates } from "@standardagents/spec"
import { Effect, Predicate, Result } from "effect"
import { loadThreadSecrets } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import type { History } from "#runtime/execution/history.ts"
import {
  HookFailed,
  NestedWriteLimit,
  NestedWriteTooDeep,
  observeHooks,
  TEXT_FIELDS,
  transformHooks,
  vetoHooks,
} from "#runtime/execution/hooks.ts"
import type { HookCall, HookScope } from "#runtime/execution/hooks.ts"
import type { AttemptDraft } from "#runtime/execution/live.ts"
import { freezeRedactor, mapStrings, redactor } from "#runtime/execution/redact.ts"
import { projectAttachment, refusedResult } from "#runtime/execution/tools.ts"
import { nowMicros } from "#runtime/store/database.ts"
import { toFilePath } from "#runtime/store/file-path.ts"
import { safeMimeType } from "#runtime/store/FileStore.ts"
import type { PendingFile } from "#runtime/store/FileStore.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import type { IdentifiedMessage, NewMessage, WriteOrigin } from "#runtime/store/model.ts"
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
  if (call === undefined) {
    return 0
  }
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
export const redactMetadata = (metadata: Record<string, unknown>, redact: (text: string) => string, result = false) => {
  const fn = freezeRedactor(redact)
  return Object.fromEntries(
    Object.entries(metadata).map(([key, value]) =>
      result && key === "error_code" && typeof value === "string"
        ? [key, value]
        : [key === "error_code" || key === "error_data" ? key : fn(key), mapStrings(value, fn, fn)],
    ),
  )
}

const redactField = (
  field: (typeof FIELDS)[number],
  value: unknown,
  redact: (text: string) => string,
  result: boolean,
) => {
  if (field === "metadata") {
    return Predicate.isObject(value) ? redactMetadata(value, redact, result) : value
  }
  if (field === "attachments") {
    return Array.isArray(value) ? value.flatMap((item) => projectAttachment(item, redact) ?? []) : value
  }
  return typeof value === "string" ? redact(value) : value
}

// Fix round 1, S5: every persisted text field a hook can write, with its metadata and its attachments' display fields,
// redacted with one set. Identity fields, the id, the parent and the subagent, keep their own policy.
export const redactFields = <M extends Partial<Record<(typeof FIELDS)[number], unknown>>>(
  message: M,
  redact: (text: string) => string,
): M => {
  const fn = freezeRedactor(redact)
  return {
    ...message,
    ...Object.fromEntries(
      FIELDS.filter((field) => Predicate.isNotNullish(message[field])).map((field) => [
        field,
        redactField(field, message[field], fn, false),
      ]),
    ),
  }
}

interface WritePolicy {
  readonly onStored?: ((seq: number) => void) | undefined
  readonly fields?: readonly (typeof FIELDS)[number][]
  readonly keepErrorCode?: boolean
  readonly finish?: (message: Message) => Message
  readonly deliveredTo?: "a" | "b"
  readonly resultPrompt?: string
  readonly dequeue?: number
  readonly files?: readonly PendingFile[]
  // Rule 25: references a queue row already stored, which a delivery carries without a second check.
  readonly stored?: readonly AttachmentRef[]
  // Design note rule C36: a crossing's message, redacted again with the full set that the insert's transaction reads.
  readonly atCommit?: ((full: ReadonlySet<string>) => (message: IdentifiedMessage) => IdentifiedMessage) | undefined
  // Client API design note rule 23: the id a client send reserved and returned, which no hook can change.
  readonly reservedId?: string
  // Rule 36: a provider attempt's draft, whose id the message starts with and whose end the insert decides.
  readonly draft?: Pick<AttemptDraft, "id" | "storing" | "stored"> | undefined
}

// Design note rule C38: what a relayed message write passes, so it learns that its own commit committed.
export interface CrossedWrite<A> {
  readonly atCommit?: ((full: ReadonlySet<string>) => (value: A) => A) | undefined
  readonly onCommitted?: ((message: Message) => void) | undefined
}

const secretId = "returned an id that holds a secret value"

// Design note rule 24: a hook may name no subagent, or a child of the thread it writes to.
const subagentProblem = (threadId: string, next: Message, current: Message) =>
  next.subagent_id === current.subagent_id || Predicate.isNullish(next.subagent_id)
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
  const { reservedId } = policy
  const original = messageOf(
    { ...draft, ...write.parent, attachments },
    reservedId ?? policy.draft?.id ?? crypto.randomUUID(),
    yield* nowMicros,
  )
  let owner: string | undefined
  // Client API section 12 item 8 against Hooks section 4.1 (design note rule 23): a client send's message keeps the id
  // its 202 returned. Each hook's new id is undone before the next hook runs, and its other changes apply. Rule 36 (B14):
  // a stored message is never pending, so a draft always ends completed or failed (M5-11 fix round 1, finding 8).
  const renamers: string[] = []
  const settle = (next: Message, hook: string): Message => {
    const ended: Message = next.status === "pending" ? { ...next, status: "completed" } : next
    if (reservedId === undefined) {
      return ended
    }
    if (next.id !== reservedId) {
      renamers.push(hook)
    }
    return { ...ended, id: reservedId }
  }
  const registry = yield* SubagentStore
  const check = Effect.fnUntraced(function* (next: Message, current: Message, hook: string) {
    const problem = yield* subagentProblem(write.threadId, next, current).pipe(
      Effect.provideService(SubagentStore, registry),
    )
    if (problem !== undefined) {
      return problem
    }
    if (next.id === current.id) {
      return
    }
    if (redact(next.id) !== next.id) {
      return secretId
    }
    if (taken && (yield* taken(next.id))) {
      return "returned the id of a message that already exists"
    }
    owner = hook
  })
  const returned = yield* before(write.hooks, "before_create_message", [], original, {
    depth,
    check,
    settle,
    origin: write.origin,
  })
  // Fix round 1, finding 3: the warning names the hooks and never the id, which a later classification could hold.
  if (renamers.length > 0) {
    yield* Effect.logWarning(
      `Hooks ${renamers.join(", ")} (before_create_message) changed the id of a client send's message. Spindle kept the id the send returned and applied the hooks' other changes.`,
    )
  }
  // Recheck 1 F1: a hook can rotate a transferred value, so the live set that redact reads learns the rows again.
  yield* loadThreadSecrets(write.threadId, write.secrets)
  // Rule 20: a reference whose canonical path names a pending file takes that path, the one the store holds, so a
  // refusal retry reads it too. The store canonicalizes every other reference and checks each path it keeps (F2).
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
  for (const field of FIELDS) {
    if (field === "attachments" || policy.fields?.includes(field) || !sameJson(original[field], hooked[field])) {
      replacements[field] = redactField(field, hooked[field], redact, policy.keepErrorCode === true)
    }
  }
  const redacted = { ...hooked, ...replacements }
  const message = policy.finish ? policy.finish(redacted) : redacted
  const chooser = hooked.id === original.id ? undefined : owner
  const unsafeId = chooser !== undefined && redact(hooked.id) !== hooked.id ? chooser : undefined
  const typed = (policy.files ?? []).map((file) => ({ ...file, mimeType: safeMimeType(file.mimeType, redact) }))
  const insert = (id: string, stored: Message = message, files: readonly PendingFile[] = typed) =>
    store.insertMessage(write.threadId, { ...stored, id }, write.origin, {
      callerSeq: write.callerSeq,
      dequeue: policy.dequeue,
      deliveredTo: policy.deliveredTo,
      resultPrompt: policy.resultPrompt,
      files,
      // Rule 25: the stored references are compared as this write redacts its own, so a label that became secret since
      // they were stored still matches.
      stored: policy.stored?.flatMap((ref) => projectAttachment(ref, redact) ?? []),
      redact,
      atCommit: policy.atCommit,
      chosenId: id === hooked.id && chooser !== undefined,
    })
  const after = Effect.fnUntraced(function* (inserted: Parameters<History["inserted"]>[0]) {
    write.history?.inserted(inserted)
    yield* observeHooks(write.hooks, "after_create_message", [inserted.message], { depth })
    return inserted
  })
  return { original, message, unsafeId, chooser, insert, after, redact, files: typed }
})

// Client API design note rule 36: a provider attempt's draft is the record its message would start as, pending, at the
// depth and under the parent its write gives it.
export const draftRecord = (write: WriteContext, draft: NewMessage) =>
  Effect.map(nowMicros, (now) => messageOf({ ...draft, ...write.parent, status: "pending" }, crypto.randomUUID(), now))

export const injectMessage = Effect.fn("injectMessage")(function* (
  write: WriteContext,
  draft: NewMessage,
  crossed: CrossedWrite<IdentifiedMessage> = {},
) {
  const { message, unsafeId, chooser, insert, after } = yield* prepareWrite(
    write,
    draft,
    { fields: ["content", "metadata"], atCommit: crossed.atCommit },
    vetoHooks<"before_create_message">,
  )
  if (unsafeId !== undefined) {
    return yield* new HookFailed({ hook: unsafeId, position: "before_create_message", problem: secretId })
  }
  // Fix round 2, T4: the full set the commit reads refuses the hook's id with the same error.
  const insertion = insert(message.id).pipe(
    Effect.catchTag("SecretInValue", (error) =>
      Effect.fail(
        chooser === undefined
          ? error
          : new HookFailed({ hook: chooser, position: "before_create_message", problem: secretId }),
      ),
    ),
  )
  return yield* after(yield* committed(insertion, crossed, (row) => row.message))
})

// Rule C38: the write and the note that it committed are one step, so an interruption cannot fall between them.
const committed = <A, E, R>(
  write: Effect.Effect<A, E, R>,
  { onCommitted }: Pick<CrossedWrite<unknown>, "onCommitted">,
  message: (row: A) => Message,
) => {
  if (onCommitted === undefined) {
    return write
  }
  return Effect.uninterruptible(Effect.tap(write, (row) => Effect.sync(() => onCommitted(message(row)))))
}

// Rule 36: the commit's note that it stored the message also ends the message's draft.
const endingDraft = (draft: Pick<AttemptDraft, "stored"> | undefined, onStored: ((seq: number) => void) | undefined) =>
  draft === undefined
    ? onStored
    : (seq: number) => {
        draft.stored()
        onStored?.(seq)
      }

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
  let { id } = message
  if (unsafeId !== undefined) {
    yield* Effect.logWarning(`Hook ${unsafeId} (before_create_message) ${secretId}. Spindle kept the generated id.`)
    id = original.id
  }
  // Rules 20 and 21: a refusal rolls the insert back. A tool result is stored again by refusedResult's rule until the
  // store takes it. Each round drops a reference, and no hook runs again. Any other message fails with the refusal.
  const attempt = (messageId: string, stored: Message, pending: readonly PendingFile[]): ReturnType<typeof insert> =>
    insert(messageId, stored, pending).pipe(
      Effect.catchTag("FileRefused", (error) => {
        const retry = refusedResult(stored, pending, error, redact)
        return retry === undefined ? Effect.fail(error) : attempt(messageId, retry, [])
      }),
    )
  const insertOnce = (messageId: string) =>
    Effect.andThen(policy.draft?.storing(messageId) ?? Effect.void, attempt(messageId, message, files))
  // A nested write can take a checked id. Retry the insert once without replaying a hook's side effects. Fix round 1,
  // finding 5 (requirement 2eb0a98d): a client send's 202 promised its id, so its message is never stored under another.
  const storeMessage = insertOnce(id).pipe(
    Effect.catchTag("MessageIdTaken", (error) => {
      if (policy.reservedId !== undefined) {
        return Effect.fail(error)
      }
      const fresh = crypto.randomUUID()
      return Effect.logWarning(
        `Message id ${JSON.stringify(redact(error.messageId))} was taken when Spindle stored the message, so Spindle stored it once under the id ${fresh}.`,
      ).pipe(Effect.andThen(insertOnce(fresh)))
    }),
  )
  const seq = policy.dequeue
  const onStored =
    seq === undefined ? endingDraft(policy.draft, policy.onStored) : () => write.hooks.execution?.recordTaken(seq)
  const inserted = yield* onStored
    ? storeMessage.pipe(
        Effect.tap((row) => Effect.sync(() => onStored(row.seq))),
        Effect.uninterruptible,
      )
    : storeMessage
  return yield* after(inserted)
})

// Threads section 2.3: text that user code writes is redacted before it is stored, as tool output is.
export const redactUpdates = (updates: Record<string, unknown>, redact: (text: string) => string) => ({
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
  crossed: CrossedWrite<MessageUpdates> = {},
) {
  const store = yield* MessageStore
  const depth = yield* depthOf(write)
  const patch = yield* vetoHooks(
    write.hooks,
    "before_update_message",
    [messageId],
    { ...updates },
    { depth, origin: write.origin },
  )
  const redacted = redactUpdates(patch, redactor(write.secrets.values))
  const update = store.updateMessage(
    write.threadId,
    messageId,
    redacted as MessageUpdates,
    write.origin,
    crossed.atCommit,
  )
  const message = yield* committed(update, crossed, (row) => row)
  write.history?.updated(message)
  yield* observeHooks(write.hooks, "after_update_message", [message], { depth })
  return message
})
