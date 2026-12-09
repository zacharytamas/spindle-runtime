import { Data, Effect, Result, Schema } from "effect"
import { Base64 } from "effect/encoding"
import { HttpServerResponse } from "effect/http"
import { threadProjector } from "#runtime/execution/projection.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { jsonBody } from "#runtime/server/body.ts"
import { newFile } from "#runtime/store/FileStore.ts"
import type { PendingFile } from "#runtime/store/FileStore.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import type { Thread } from "#runtime/store/model.ts"
import type { Stores } from "#runtime/store/sqlite.ts"

class SendRefused extends Data.TaggedError("SendRefused")<{
  readonly code: "invalid_body" | "thread_terminated"
}> {}

// Server rule 20: a send whose admission reaches the request's deadline before it commits admits nothing.
class SendLate extends Data.TaggedError("SendLate") {}

// Client API section 12 item 4: data and a thumbnail are base64, or the send answers 400. Spindle checks a thumbnail and
// does not store it, since an AttachmentRef has no field for one.
const Base64Text = Schema.String.check(Schema.makeFilter((data: string) => Result.isSuccess(Base64.decode(data))))

// Client API section 12 and design note rule 9: SendMessageRequest, with unknown members ignored.
const sendBody = jsonBody(
  Schema.Struct({
    role: Schema.Literals(["user", "assistant", "system"]),
    content: Schema.optionalKey(Schema.String),
    attachments: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          mimeType: Schema.String,
          data: Base64Text,
          width: Schema.optionalKey(Schema.Natural),
          height: Schema.optionalKey(Schema.Natural),
          thumbnail: Schema.optionalKey(Base64Text),
        }),
      ),
    ),
  }),
)

// The schema checked every field newFile reads, so a refusal here is one the schema missed and still answers 400.
const filesOf = (attachments: readonly unknown[]) =>
  Effect.forEach(
    attachments,
    (attachment) => {
      const file = newFile(attachment)
      return file !== undefined && Result.isSuccess(file)
        ? Effect.succeed<PendingFile>(file.success)
        : Effect.fail(new SendRefused({ code: "invalid_body" }))
    },
    { concurrency: 1 },
  )

const refuse = () => Effect.succeed(false)

// Client API section 12 and design note rule 23. Items 1 and 2: a role of the three, and content that is not blank or at
// least one attachment. Item 3: a terminated thread answers 423, read again by the admission's fence. Items 4 to 6: the
// files, the woken entry with its reserved id, and the cleared hold commit in one transaction, and the 202 follows that
// commit without waiting for the execution. Fix round 1, findings 3 and 5: under the admission's write lock, the id the
// 202 returns must not redact with the thread's current classification (rule 13), and no message or entry may hold it.
// Either refusal admits nothing and answers 500.
export const sendMessage = Effect.fnUntraced(function* (thread: Thread, bytes: Uint8Array, deadline: bigint) {
  const { role, content = "", attachments = [] } = yield* sendBody(bytes)
  if (content.trim() === "" && attachments.length === 0) {
    return yield* new SendRefused({ code: "invalid_body" })
  }
  const files = yield* filesOf(attachments)
  if (thread.terminated !== null) {
    return yield* new SendRefused({ code: "thread_terminated" })
  }
  const messageId = crypto.randomUUID()
  const services = yield* Effect.context<Registry | Stores>()
  const admitIf = Effect.gen(function* () {
    if ((yield* threadProjector(thread.id)).classifies(messageId)) {
      return false
    }
    return !(yield* MessageStore.use((store) => store.messageIdTaken(messageId)))
  }).pipe(
    // A thread whose secrets cannot be read cannot be shown the id is publishable.
    Effect.catchTags({
      FlowEnded: refuse,
      HandleExpired: refuse,
      InvalidSealedEnv: refuse,
      ThreadDeleting: refuse,
      ThreadNotFound: refuse,
    }),
    Effect.provideContext(services),
  )
  const admission = { kind: "message", author: "client", role, content, messageId, files } as const
  yield* (yield* ThreadSupervisor)
    .sendClient(thread.id, admission, { deadline: { at: deadline, late: () => new SendLate() }, admitIf })
    .pipe(Effect.catchTag("ThreadTerminated", () => Effect.fail(new SendRefused({ code: "thread_terminated" }))))
  return HttpServerResponse.jsonUnsafe({ status: "queued", messageId }, { status: 202 })
})
