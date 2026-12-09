import type { AttachmentRef, GetMessagesOptions, Message, MessagesResult, ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { loadThreadSecrets, newSecrets } from "#runtime/execution/env.ts"
import { mapStrings, REDACTED, redactor } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { servicesOf } from "#runtime/execution/thread-state.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Server design note rule 13: a record the runtime returns is one function of the stored row and of the thread's
// secret set when it is read. The set is the thread's classified rows, the registry's declared values, and what its
// tree's admissions classified. A value no source classifies any more is not redacted from history that echoed it.
const currentSecrets = (threadId: string) =>
  Effect.gen(function* () {
    const known = newSecrets(new Set(yield* ThreadStore.use((store) => store.classified(threadId))))
    yield* learnRegistrySecrets(known)
    return (yield* loadThreadSecrets(threadId, known)).values
  })

// Every string field of a record is text it holds, a stored tool call id and the subagent labels the store joins in
// included, and so is every key and string of its metadata and attachments. M4-3b fix round 1, F3: the projection keeps
// only the ids and enums the runtime made, so a text field the record gains later is redacted without a change here.
const KEPT: ReadonlySet<string> = new Set([
  "id",
  "role",
  "parent_id",
  "status",
  "tool_status",
  "subagent_id",
  "subagent_spawn_group_id",
] satisfies readonly (keyof Message)[])

// M4-3b fix round 2, F3: the ids the projection keeps stay canonical, so a caller's references stay stable. A hook may
// choose a message's id (Hooks section 4.1), and a nested record's parent_id copies its caller's, so an id can hold a
// value classified after it was stored. A redacted id would change, and two could collide, so the page is refused.
const IDS = ["id", "parent_id", "subagent_id", "subagent_spawn_group_id"] as const

const ATTACHMENT_IDS = ["id", "path"] as const

// Client API design note rule 13: a MIME type that would redact is sent as application/octet-stream, never as a
// redacted type a client would try to parse. Attachment id and path are stable identifiers, so classifying either
// refuses the record instead of returning an unusable reference.
const mimeTypeOf = (type: string, redact: (text: string) => string) =>
  redact(type) === type ? type : "application/octet-stream"

const projectAttachment = (attachment: AttachmentRef, redact: (text: string) => string): AttachmentRef => {
  const classified = (field: (typeof ATTACHMENT_IDS)[number]) => {
    const value = attachment[field]
    return typeof value === "string" && redact(value) !== value
  }
  if (someIndex(ATTACHMENT_IDS, classified)) {
    throw new Error("publicMessages cannot publish an attachment identifier that holds a classified value")
  }
  const projected = mapStrings(attachment, redact)
  return {
    ...projected,
    id: attachment.id,
    type: attachment.type,
    path: attachment.path,
    ...(typeof attachment.mimeType === "string" && { mimeType: mimeTypeOf(attachment.mimeType, redact) }),
  }
}

const projectMessage = (message: Message, redact: (text: string) => string): Message => {
  const classified = (field: (typeof IDS)[number]) => {
    const id = message[field]
    return typeof id === "string" && redact(id) !== id
  }
  if (someIndex(IDS, classified)) {
    throw new Error("publicMessages cannot publish a message id that holds a classified value")
  }
  const text = Object.entries(message).flatMap(([field, value]) =>
    typeof value === "string" && !KEPT.has(field) ? [[field, redact(value)] as const] : [],
  )
  return {
    ...message,
    ...Object.fromEntries(text),
    ...(message.metadata && { metadata: mapStrings(message.metadata, redact, redact) }),
    ...(message.attachments && { attachments: message.attachments.map((a) => projectAttachment(a, redact)) }),
  }
}

// Rule 14: what M5's reads will return, for a package that returns thread data. The page's metadata is the canonical
// page's, and each record is projected as it is read.
export const publicMessages = async (state: ThreadState, options?: GetMessagesOptions): Promise<MessagesResult> => {
  const services = servicesOf(state)
  if (services === undefined) {
    throw new TypeError("publicMessages takes a ThreadState that Spindle made")
  }
  const page = await state.getMessages(options)
  const secrets = await Effect.runPromiseWith(services)(currentSecrets(state.threadId))
  const redact = redactor(secrets)
  return { ...page, messages: page.messages.map((message) => projectMessage(message, redact)) }
}

// Client API design note rule 19 (Client API section 7 item 7): the preview is cut to this many code points.
const PREVIEW_LENGTH = 200

// Rule 19: the content is screened, its whitespace collapsed, and screened again, so a secret that collapsing joins is
// caught. A cut that would split a [redacted] marker falls before it. Empty content previews as null.
const previewOf = (content: string | null, redact: (text: string) => string) => {
  if (content === null) {
    return null
  }
  const points = [...redact(redact(content).replaceAll(/\s+/gu, " ").trim())]
  if (points.length === 0) {
    return null
  }
  if (points.length <= PREVIEW_LENGTH) {
    return points.join("")
  }
  // A marker that starts within its own length of the cut would cross it.
  const first = PREVIEW_LENGTH - REDACTED.length + 1
  const crossing = points
    .slice(first, PREVIEW_LENGTH)
    .findIndex((_, i) => points.slice(first + i, first + i + REDACTED.length).join("") === REDACTED)
  return points.slice(0, crossing === -1 ? PREVIEW_LENGTH : first + crossing).join("")
}

// Rule 13: the thread's current secret set as a projector for the records the Client API returns. text redacts a label
// or a tag. classifies tells a stable identifier that holds a classified value, which refuses its record: a redacted id
// would change, and two could collide. message projects a message record and throws for such an id, and mimeType
// sends a type that would redact as application/octet-stream. preview is a listing's last_message_preview (rule 19).
export const threadProjector = (threadId: string) =>
  Effect.map(currentSecrets(threadId), (secrets) => {
    const text = redactor(secrets)
    return {
      text,
      classifies: (id: string) => text(id) !== id,
      message: (message: Message) => projectMessage(message, text),
      mimeType: (type: string) => mimeTypeOf(type, text),
      preview: (content: string | null) => previewOf(content, text),
    }
  })
