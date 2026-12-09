import { Clock, Data, Effect, Result, Schema } from "effect"
import { Base64 } from "effect/encoding"
import { HttpServerResponse } from "effect/http"
import { threadProjector } from "#runtime/execution/projection.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { Unpublishable } from "#runtime/server/api/thread.ts"
import { jsonBody } from "#runtime/server/body.ts"
import { newFile, type PendingFile } from "#runtime/store/FileStore.ts"
import type { Thread } from "#runtime/store/model.ts"

class SendRefused extends Data.TaggedError("SendRefused")<{
  readonly code: "invalid_body" | "thread_terminated"
}> {}

// Server rule 20: a send that reaches admission past the request's deadline admits nothing.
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
const filesOf = (attachments: ReadonlyArray<unknown>) =>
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

// Client API section 12 and design note rule 23. Items 1 and 2: a role of the three, and content that is not blank or at
// least one attachment. Item 3: a terminated thread answers 423, read again by the admission's fence. Rule 13: the id
// the 202 returns must not redact. Items 4 to 6: the files, the woken entry with its reserved id, and the cleared hold
// commit in one transaction, and the 202 follows that commit without waiting for the execution.
export const sendMessage = Effect.fnUntraced(function* (thread: Thread, bytes: Uint8Array, deadline: bigint) {
  const { role, content = "", attachments = [] } = yield* sendBody(bytes)
  if (content.trim() === "" && attachments.length === 0) return yield* new SendRefused({ code: "invalid_body" })
  const files = yield* filesOf(attachments)
  if (thread.terminated !== null) return yield* new SendRefused({ code: "thread_terminated" })
  const messageId = crypto.randomUUID()
  if ((yield* threadProjector(thread.id)).classifies(messageId)) return yield* new Unpublishable()
  if ((yield* Clock.monotonicTimeNanos) >= deadline) return yield* new SendLate()
  const admission = { kind: "message", author: "client", role, content, messageId, files } as const
  yield* (yield* ThreadSupervisor)
    .sendClient(thread.id, admission)
    .pipe(Effect.catchTag("ThreadTerminated", () => Effect.fail(new SendRefused({ code: "thread_terminated" }))))
  return HttpServerResponse.jsonUnsafe({ status: "queued", messageId }, { status: 202 })
})
