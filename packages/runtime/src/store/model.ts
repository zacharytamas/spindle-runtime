import type { EnvValueType, Message, QueueMessageInput, ThreadStatus } from "@standardagents/spec"
import { Data } from "effect"
import type { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"

export interface Thread {
  readonly id: string
  readonly agentId: string
  readonly parentId: string | null
  readonly arguments: Readonly<Record<string, unknown>>
  // A child's subagent_create arguments, written once. Null on a root.
  readonly creationArguments: Readonly<Record<string, unknown>> | null
  readonly initializedAt: number | null
  readonly createdAt: number
  readonly terminated: number | null
  readonly status: ThreadStatus
  readonly handoffEntry: { readonly prompt: string; readonly tool: string } | null
  // Client API design note section 1: the ThreadUser id of the key that created the tree, or null for a CLI tree.
  readonly owner: string | null
  readonly tags: readonly string[]
  // Section 5: a deletion's mark, and a tombstone, which every route treats as missing.
  readonly deletingAt: number | null
  readonly purgedAt: number | null
}

export interface ThreadEnv {
  readonly name: string
  readonly value: string
  readonly type: EnvValueType
  // Rule 47: a parent transferred the value, so it is a secret of this thread whatever its display type.
  readonly transfer: boolean
  // M4-5 fix round 2, F1: where the current value came from. A thread's id when that thread's own setEnv chose it, and
  // propagation and transfer copy it unchanged. INSTANCE_ORIGIN when the instance's configuration supplied it. Null for
  // a legacy row whose origin cannot be told, or a row a writer without the column wrote.
  readonly origin: string | null
}

export const INSTANCE_ORIGIN = "instance"

export interface NewThread {
  readonly agentId: string
  readonly parentId?: string | null
  readonly arguments?: Readonly<Record<string, unknown>>
  // Client API design note rule 14: a root's owner, tags, and sealed env, written in its insert transaction.
  readonly owner?: string | null | undefined
  readonly tags?: readonly string[] | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
  // Server rule 20: a request's monotonic deadline, which a create that reaches it commits nothing past.
  readonly deadline?: bigint | undefined
}

export type NewMessage = Pick<Message, "role"> &
  Partial<
    Pick<
      Message,
      | "content"
      | "name"
      | "tool_calls"
      | "tool_call_id"
      | "tool_status"
      | "status"
      | "attachments"
      | "reasoning_content"
      | "reasoning_details"
      | "prompt"
      | "parent_id"
      | "depth"
      | "silent"
      | "metadata"
      | "subagent_id"
    >
  >

// A queued message, with the child reference that only the runtime sets on traffic a child sends up (rule 23).
export type QueuedMessage = QueueMessageInput & { readonly subagent_id?: string }

// Client API design note rule 23: a client send's message, which may hold any of the three roles. Its entry reserves the
// id that the send returned, and only such an entry may hold a system message.
export type ClientMessage = Omit<QueuedMessage, "role"> & { readonly role: "user" | "assistant" | "system" }

export type QueueEntry =
  | { readonly kind: "agent"; readonly agentName: string }
  | { readonly kind: "message"; readonly message: QueuedMessage; readonly messageId?: undefined }
  | { readonly kind: "message"; readonly message: ClientMessage; readonly messageId: string }
  | {
      readonly kind: "tool"
      readonly side?: "a" | "b" | null
      readonly toolName: string
      readonly toolKind?: "tool" | "prompt" | "agent" | "lifecycle"
      readonly args: Readonly<Record<string, unknown>>
    }

export type Queued = QueueEntry & { readonly seq: number; readonly queuedAt: number }

export class ThreadNotFound extends Data.TaggedError("ThreadNotFound")<{ readonly threadId: string }> {}

export class MessageNotFound extends Data.TaggedError("MessageNotFound")<{
  readonly threadId: string
  readonly messageId: string
}> {}

export type IdentifiedMessage = NewMessage & Pick<Message, "id" | "created_at">

export interface HistoryRow {
  readonly message: Message
  readonly seq: number
  readonly callerSeq: number | null
}

// The revision is null when the read ran inside a caller's transaction, which may still roll back what it read.
export interface ThreadHistory {
  readonly revision: number | null
  readonly rows: readonly HistoryRow[]
}

export class MessageIdTaken extends Data.TaggedError("MessageIdTaken")<{ readonly messageId: string }> {
  override get message() {
    return `a message with id ${JSON.stringify(this.messageId)} already exists`
  }
}

export class ValueNotJson extends Data.TaggedError("ValueNotJson")<{
  readonly field: string
  readonly path: string
  readonly found: string
}> {
  override get message() {
    return `${this.field} holds ${this.found} at ${this.path}, which JSON cannot represent`
  }
}

export class InvalidMessagesQuery extends Data.TaggedError("InvalidMessagesQuery")<{
  readonly option: "limit" | "offset" | "maxDepth"
  readonly value: number
}> {
  override get message() {
    return `getMessages option ${this.option} must be a non-negative integer, got ${this.value}`
  }
}

// Design note rule C17: a value written through a handle on another thread holds a secret of the writer.
export class SecretInValue extends Data.TaggedError("SecretInValue") {
  override get message() {
    return "A write through a handle on another thread holds a secret of the caller, so Spindle wrote nothing"
  }
}

// A lone surrogate has no UTF-8 encoding and would collide with a different SQLite key.
export const loneSurrogate = /[\uD800-\uDFFF]/u

export class KeyNotWellFormed extends Data.TaggedError("KeyNotWellFormed")<{ readonly key: string }> {
  override get message() {
    return `key ${JSON.stringify(this.key)} holds a lone surrogate, so it is not well-formed Unicode and cannot be stored as UTF-8`
  }
}

export class ThreadBusy extends Data.TaggedError("ThreadBusy")<{ readonly threadId: string }> {
  override get message() {
    return `thread ${this.threadId} already has a running execution`
  }
}

export class ThreadTerminated extends Data.TaggedError("ThreadTerminated")<{
  readonly threadId: string
  readonly terminated: number
}> {
  override get message() {
    return `thread ${this.threadId} is terminated, so it takes no new message, queued work, or execution`
  }
}

// A write of an execution whose flow no longer holds the thread: another process settled it as lost, or terminate
// settled it.
export class FlowEnded extends Data.TaggedError("FlowEnded")<{
  readonly threadId: string
  readonly flowId: string
  readonly why: "terminated" | "superseded"
}> {
  override get message() {
    return this.why === "terminated"
      ? `thread ${this.threadId} was terminated, so execution ${this.flowId} may not write to it`
      : `execution ${this.flowId} no longer holds thread ${this.threadId}, so it may not write to it`
  }
}

export class QueueEntryGone extends Data.TaggedError("QueueEntryGone")<{ readonly seq: number }> {}

// Server rule 23: what a claim reads of its tree's root under the write lock.
export interface RootFacts {
  readonly id: string
  readonly held: boolean
  // The holder whose local provider the tree runs with, or null for the project's providers.
  readonly scriptHolder: string | null
  readonly settings: string | null
  // The queue sequence of the human send that stored the settings and last cleared a hold.
  readonly settingsSeq: number | null
}

// Fix round 1, item 2: why a claim left its thread unclaimed. The tree is held, another holder's local provider serves
// it, or this process is writing a stop's hold.
export type Refusal = "held" | "foreign" | "stopping"

// What a claim did: false when the thread was not at rest or had nothing to run, the refusal that left it unclaimed, or
// that it claimed the thread, "start" when the thread held a start obligation (review R2).
export type Claimed = boolean | "start" | Refusal
export const tookThread = (claimed: Claimed) => claimed === true || claimed === "start"

export interface Claim {
  readonly holder: string
  readonly flowId: string
  // Quality review, finding 5: the store refuses every ordinary start on a held tree under the write lock. The claiming
  // process's stop adds two things: no start while it writes a stop's hold, and a thread that one of its own live
  // blocking waits observes, which rule 23 lets it start on a tree its stop held.
  readonly stop?: {
    readonly writing: () => boolean
    readonly exempt: (threadId: string, root: RootFacts) => Effect.Effect<boolean, SqlError>
  }
  // Called under the same lock as the claim commits, with its root.
  readonly selected?: (root: RootFacts) => void
}

// Server rule 23: what a human send's admission stores on its tree's root. A send that names a local provider records
// the holder that installed it, the only one that may claim the tree. A client send carries no send options and only
// clears the tree's hold, preserving any stored caps or local-provider pin.
export type HumanSend =
  | {
      readonly settings: string | ((secrets: ReadonlySet<string>) => string)
      readonly scriptHolder: string | null
      readonly secrets?: ReadonlySet<string>
      readonly declared?: (identity: Pick<Thread, "agentId" | "handoffEntry">) => {
        readonly names: ReadonlySet<string>
        readonly values: ReadonlySet<string>
      }
    }
  | "clearHold"

export interface Holder {
  readonly id: string
  readonly pid: number
}

export class HandleExpired extends Data.TaggedError("HandleExpired") {
  override get message() {
    return "This handle has expired. Use a current thread handle."
  }
}

// A ThreadState call whose arguments break the method's contract. Threads section 11.3: the promise rejects.
export class InvalidArguments extends Data.TaggedError("InvalidArguments")<{ readonly message: string }> {}

export const invalid = (message: string): Promise<never> => Promise.reject(new InvalidArguments({ message }))

// A value that cannot cross into or out of a runCode sandbox: Code Execution section 3.5 and design note rule 15.
export class SerializationError extends Data.TaggedError("SerializationError")<{ readonly message: string }> {}

// A file operation that the thread's file tree refuses. The reason completes a sentence about the path.
export class FileRefused extends Data.TaggedError("FileRefused")<{ readonly path: string; readonly reason: string }> {
  override get message() {
    return `The path ${JSON.stringify(this.path)} ${this.reason}`
  }
}

// A relayed handle's chain names each origin it was reached through, with the thread that origin wrote to.
// Design note rules C24 and C29: the execution that holds a link's flow, when the link's code runs in one. A direct run on
// another thread is pending on it from the call, and ends when its signal aborts.
export interface LinkRun {
  readonly signal: AbortSignal
  readonly track: (operation: string) => () => void
  // Fix round 2, T3: every flow that waits on the run, transitively (rule C34).
  readonly callers?: readonly string[]
}

// Fix round 1, S7: a link made by a crossing carries the names its thread declares secret, as far as the crossing knows
// them, so every later crossing of the chain classifies that thread's text rows with them.
export type Chain = readonly {
  readonly threadId: string
  readonly origin: WriteOrigin
  readonly run?: LinkRun
  readonly names?: ReadonlySet<string> | undefined
  // Fix round 1, S2: set on the link a relayed message write adds for its target's hooks. The link holds while the
  // member's termination condition holds on its thread, which the fence reads in the store with the origin's snapshot.
  readonly guards?: "insert" | "write" | undefined
}[]

export type WriteOrigin =
  | { readonly kind: "external" }
  | { readonly kind: "flow"; readonly flowId: string }
  | {
      readonly kind: "handle"
      readonly flowId: string | null
      readonly terminated: number | null
      readonly expired: () => boolean
      readonly chain?: Chain
      // Design note rule C36: set on a write through a relayed handle. The full set of its crossing, read in the
      // caller's transaction: the live set joined with what every thread of the crossing classifies then.
      readonly fullSet?: (sql: SqlClient) => Effect.Effect<ReadonlySet<string>, SqlError>
    }

export const external = { kind: "external" } satisfies WriteOrigin
export const originFlow = (origin: WriteOrigin) => (origin.kind === "external" ? null : origin.flowId)

export class CallerHasOpenCalls extends Data.TaggedError("CallerHasOpenCalls")<{ readonly messageId: string }> {
  override get message() {
    return `Message ${this.messageId} has open tool calls. Wait for the run to settle before deleting it.`
  }
}
