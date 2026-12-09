import { Data, Effect, Option, Result, Stream } from "effect"
import { HttpServerResponse } from "effect/http"
import { beforeDeadline, sleepUntil } from "#runtime/execution/deadline.ts"
import { threadProjector } from "#runtime/execution/projection.ts"
import { toFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"

class FileReadRefused extends Data.TaggedError("FileReadRefused")<{
  readonly code: "invalid_path" | "file_not_found"
}> {}

// Client API design note rule 20: a browser that opened one of these types inline would run it, so it is downloaded.
const ACTIVE = new Set(["text/html", "image/svg+xml", "application/xhtml+xml"])
const essence = (type: string) => (type.split(";")[0] ?? "").trim().toLowerCase()

class FileTimedOut extends Data.TaggedError("FileTimedOut") {}

// Server design note rule 20 and M5-5 fix round 1, F3: the request's deadline holds until the body ends. A chunk read
// that settles at or after it is never sent, and the deadline fails the stream even while no read is pending, so the
// transport ends the transfer incomplete.
const deadlined = <E, R>(
  chunks: number,
  read: (index: number) => Effect.Effect<Uint8Array, E, R>,
  threadId: string,
  deadline: bigint,
) => {
  const late = Effect.andThen(
    Effect.logWarning(`file thread ${threadId} status 200 endpoint_timeout`),
    Effect.fail(new FileTimedOut()),
  )
  return Stream.range(0, chunks - 1).pipe(
    Stream.mapEffect((index) =>
      Effect.flatMap(
        beforeDeadline(read(index), deadline),
        Option.match({ onNone: () => late, onSome: Effect.succeed }),
      ),
    ),
    Stream.interruptWhen(Effect.andThen(sleepUntil(deadline), late)),
  )
}

// Client API section 14 and design note rules 12, 13, and 20. tail is the decoded segments after fs, joined by /, and
// empty for the root directory. One read takes the file's content id and type, and the body streams one stored chunk
// at a time, unchanged. The type is projected with the thread's current secret set. A missing file and a directory,
// the root's included, answer 404.
export const fileRead = Effect.fnUntraced(function* (threadId: string, tail: string, deadline: bigint) {
  const path = Result.getOrUndefined(toFilePath(`/${tail}`))
  if (path === undefined) {
    return yield* new FileReadRefused({ code: "invalid_path" })
  }
  const files = yield* FileStore
  const opened = yield* files
    .openStream(threadId, path, external)
    .pipe(Effect.catchTag("FileRefused", () => Effect.succeed(null)))
  if (opened === null) {
    return yield* new FileReadRefused({ code: "file_not_found" })
  }
  const project = yield* threadProjector(threadId)
  const read = (index: number) => files.readChunk(threadId, path, opened.contentId, index, external)
  const body = deadlined(opened.totalChunks, read, threadId, deadline)
  const headers = {
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox",
    ...(ACTIVE.has(essence(opened.mimeType)) && { "content-disposition": "attachment" }),
  }
  return HttpServerResponse.stream(body, { status: 200, contentType: project.mimeType(opened.mimeType), headers })
})
