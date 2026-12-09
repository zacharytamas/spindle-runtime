import { Data, Effect, Result, Stream } from "effect"
import { HttpServerResponse } from "effect/http"
import { threadProjector } from "#runtime/execution/projection.ts"
import { toFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"

class FileReadRefused extends Data.TaggedError("FileReadRefused")<{
  readonly code: "invalid_path" | "file_not_found"
}> {}

// Client API design note rule 20: a browser that opened one of these types inline would run it, so it is downloaded.
const ACTIVE = ["text/html", "image/svg+xml", "application/xhtml+xml"]
const essence = (type: string) => (type.split(";")[0] ?? "").trim().toLowerCase()

// Client API section 14 and design note rules 12, 13, and 20. tail is the decoded segments after fs, joined by /, and
// empty for the root directory. One read takes the file's content id and type, and the body streams one stored chunk
// at a time, unchanged. The type is projected with the thread's current secret set. A missing file and a directory,
// the root's included, answer 404.
export const fileRead = Effect.fnUntraced(function* (threadId: string, tail: string) {
  const path = Result.getOrUndefined(toFilePath(`/${tail}`))
  if (path === undefined) return yield* new FileReadRefused({ code: "invalid_path" })
  const files = yield* FileStore
  const opened = yield* files
    .openStream(threadId, path, external)
    .pipe(Effect.catchTag("FileRefused", () => Effect.succeed(null)))
  if (opened === null) return yield* new FileReadRefused({ code: "file_not_found" })
  const project = yield* threadProjector(threadId)
  const body = Stream.range(0, opened.totalChunks - 1).pipe(
    Stream.mapEffect((index) => files.readChunk(threadId, path, opened.contentId, index, external)),
  )
  const headers = {
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox",
    ...(ACTIVE.includes(essence(opened.mimeType)) && { "content-disposition": "attachment" }),
  }
  return HttpServerResponse.stream(body, { status: 200, contentType: project.mimeType(opened.mimeType), headers })
})
