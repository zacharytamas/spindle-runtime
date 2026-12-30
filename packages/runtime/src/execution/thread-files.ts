import type { FileChunk, ThreadState, WriteFileOptions } from "@standardagents/spec"
import { Context, Effect, Predicate, Result } from "effect"
import { isPlain } from "#runtime/execution/redact.ts"
import { child, globMatcher, parent, root, segmentProblem, toFilePath } from "#runtime/store/file-path.ts"
import type { FilePath } from "#runtime/store/file-path.ts"
import { FileStore, tooLarge, transactionBytes } from "#runtime/store/FileStore.ts"
import { toPlainObject } from "#runtime/store/json.ts"
import { invalid, ValueNotJson } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { describeCause } from "#runtime/untrusted.ts"

// The members of the state and the bridge that the file methods use, so this module needs nothing from
// thread-state.ts.
interface FileContext {
  readonly thread: { readonly id: string }
  readonly services: Context.Context<Stores>
}

interface FileBridge {
  readonly check: () => void
  readonly run: <A, E>(effect: Effect.Effect<A, E, Stores>) => Promise<A>
  readonly origin: WriteOrigin
}

type FileMember =
  | "writeFile"
  | "readFile"
  | "readFileStream"
  | "statFile"
  | "readdirFile"
  | "unlinkFile"
  | "mkdirFile"
  | "rmdirFile"
  | "moveFile"
  | "renameFile"
  | "getFileStats"
  | "grepFiles"
  | "findFiles"
  | "getFileThumbnail"

const utf8 = new TextEncoder()

// Design note section 3 rule 3: the root always exists, so no method may write, remove or move it. A write also gets the
// path as supplied, which a crossing checks as an identifier beside the canonical path (rule C36, R2).
const at = <A>(
  method: string,
  input: unknown,
  use: (path: FilePath, supplied: string) => Promise<A>,
  changes = false,
): Promise<A> => {
  if (typeof input !== "string") {
    return invalid(`${method} takes a string path`)
  }
  const path = toFilePath(input)
  if (Result.isFailure(path)) {
    return invalid(`${method}: ${path.failure}`)
  }
  if (changes && path.success === root) {
    return invalid(`${method} cannot change the root directory`)
  }
  return use(path.success, input)
}

const isDimension = (value: unknown): value is number | undefined =>
  value === undefined || (Number.isSafeInteger(value) && Number(value) > 0)

// Each intrinsic getter brand-checks its receiver across realms and ignores the prototype and own properties, so user
// code can neither fake a buffer nor shadow its buffer, offset or length. The ArrayBuffer getter throws for anything
// but an ArrayBuffer, a SharedArrayBuffer included.
const getter = (prototype: object, name: string) => Object.getOwnPropertyDescriptor(prototype, name)?.get
const arrayBufferLength = getter(ArrayBuffer.prototype, "byteLength")
const arrayBufferDetached = getter(ArrayBuffer.prototype, "detached")
const isArrayBuffer = (value: unknown): value is ArrayBuffer => {
  try {
    arrayBufferLength?.call(value)
    return true
  } catch {
    return false
  }
}
const viewKinds = [Object.getPrototypeOf(Uint8Array.prototype), DataView.prototype].map((prototype) => ({
  buffer: getter(prototype, "buffer"),
  byteOffset: getter(prototype, "byteOffset"),
  byteLength: getter(prototype, "byteLength"),
}))

// The true buffer, offset and length of an ArrayBuffer, a typed array or a DataView, or undefined for anything else.
const bufferParts = (data: unknown): { buffer: unknown; byteOffset: number; byteLength: number } | undefined => {
  if (isArrayBuffer(data)) {
    return { buffer: data, byteOffset: 0, byteLength: arrayBufferLength?.call(data) }
  }
  for (const kind of viewKinds) {
    try {
      return {
        buffer: kind.buffer?.call(data),
        byteOffset: kind.byteOffset?.call(data),
        byteLength: kind.byteLength?.call(data),
      }
    } catch {
      // A getter threw, so the value is not this kind of view.
    }
  }
  return undefined
}

// The store refuses more than 256 MiB before it reads a byte, so an oversized buffer is never copied and only its size
// is taken.
const copyBytes = (data: unknown) => {
  if (typeof data === "string") {
    return utf8.encode(data)
  }
  const parts = bufferParts(data)
  if (parts === undefined || !isArrayBuffer(parts.buffer)) {
    return "writeFile takes a string, an ArrayBuffer or an ArrayBuffer view"
  }
  if (arrayBufferDetached?.call(parts.buffer) === true) {
    return "writeFile takes a buffer that has not been transferred"
  }
  if (parts.byteLength > transactionBytes) {
    return parts.byteLength
  }
  return new Uint8Array(new Uint8Array(parts.buffer, parts.byteOffset, parts.byteLength))
}

// Rule 1: the bytes are copied before writeFile returns its promise, so a caller that reuses its buffer changes
// nothing that is stored. Rule 5 checks the options, each read once, and the store gets the values that were checked.
// Design note rule C36 and R3: the metadata is taken with the bytes, and a failure to encode or size them is taken too,
// so the write refuses what the call saw whatever the caller does to its objects afterward.
const writeArguments = (data: unknown, mimeType: unknown, options: unknown) => {
  if (typeof mimeType !== "string" || mimeType === "") {
    return "writeFile takes a nonempty string mimeType"
  }
  if (options !== undefined && !Predicate.isObject(options)) {
    return "writeFile takes an options object"
  }
  const { metadata, width, height } = options ?? {}
  if (metadata !== undefined && !(Predicate.isObject(metadata) && isPlain(metadata))) {
    return "writeFile metadata must be an object"
  }
  if (!isDimension(width) || !isDimension(height)) {
    return "writeFile width and height must be positive integers"
  }
  const bytes = copyBytes(data)
  if (typeof bytes === "string") {
    return bytes
  }
  if (typeof bytes === "number") {
    return { refused: (path: FilePath) => tooLarge(path, bytes) }
  }
  const taken = metadata === undefined ? undefined : toPlainObject(metadata)
  if (taken !== undefined && Result.isFailure(taken)) {
    return { refused: () => Effect.fail(new ValueNotJson({ field: "the file metadata", ...taken.failure })) }
  }
  const checked: WriteFileOptions = {
    ...(taken !== undefined && { metadata: taken.success }),
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
  }
  return { bytes, options: checked }
}

const fileWrites = (
  files: Context.Service.Shape<typeof FileStore>,
  threadId: string,
  { run, origin }: FileBridge,
): Pick<ThreadState, "writeFile" | "mkdirFile" | "unlinkFile" | "rmdirFile" | "moveFile" | "renameFile"> => ({
  writeFile: async (input, data, mimeType, options) => {
    const checked = writeArguments(data, mimeType, options)
    if (typeof checked === "string") {
      return invalid(checked)
    }
    return at(
      "writeFile",
      input,
      (path, supplied) =>
        run(
          "refused" in checked
            ? checked.refused(path)
            : files.writeFile(threadId, path, checked.bytes, mimeType, checked.options, origin, [supplied]),
        ),
      true,
    )
  },
  // Rule 6: the root is a directory that already exists, so mkdirFile("/") returns it.
  mkdirFile: async (input) =>
    at("mkdirFile", input, (path, supplied) => run(files.mkdirFile(threadId, path, origin, [supplied]))),
  unlinkFile: async (input) =>
    at("unlinkFile", input, (path, supplied) => run(files.unlinkFile(threadId, path, origin, [supplied])), true),
  rmdirFile: async (input) =>
    at("rmdirFile", input, (path, supplied) => run(files.rmdirFile(threadId, path, origin, [supplied])), true),
  moveFile: async (source, destination) =>
    at(
      "moveFile",
      source,
      (from, given) =>
        at(
          "moveFile",
          destination,
          (to, supplied) => run(files.moveFile(threadId, from, to, origin, [given, supplied])),
          true,
        ),
      true,
    ),
  renameFile: async (input, newName) => {
    if (typeof newName !== "string") {
      return invalid("renameFile takes a string name")
    }
    if (newName.includes("/")) {
      return invalid("renameFile takes a bare name, without a / separator")
    }
    const problem = segmentProblem(newName)
    if (problem !== undefined) {
      return invalid(`renameFile name ${JSON.stringify(newName)} ${problem}`)
    }
    return at(
      "renameFile",
      input,
      (path, supplied) => run(files.moveFile(threadId, path, child(parent(path), newName), origin, [supplied])),
      true,
    )
  },
})

const fileReads = (
  files: Context.Service.Shape<typeof FileStore>,
  threadId: string,
  { run, origin }: FileBridge,
): Pick<ThreadState, "readFile" | "readFileStream" | "statFile" | "readdirFile" | "getFileThumbnail"> => {
  // Rule 10: each step is one read through the bridge, so an expired handle or a changed file throws on the next step.
  const chunks = async function* (
    path: FilePath,
    opened: { readonly contentId: string; readonly moveId: string | null; readonly totalChunks: number },
    signal: AbortSignal | undefined,
  ) {
    const { totalChunks } = opened
    for (let index = 0; index < totalChunks; index++) {
      if (signal?.aborted) {
        return
      }
      // oxlint-disable-next-line no-await-in-loop -- Each chunk is read lazily on demand so abort or expiration stops the stream before the next chunk.
      const data = await run(files.readChunk(threadId, path, opened, index, origin))
      // Spec section 9.4 item 6: an abort during the read stops the stream before it yields that chunk.
      if (signal?.aborted) {
        return
      }
      yield { data, index, totalChunks, isLast: index === totalChunks - 1 } satisfies FileChunk
    }
  }
  return {
    readFile: async (input) => at("readFile", input, (path) => run(files.readFile(threadId, path, origin))),
    statFile: async (input) => at("statFile", input, (path) => run(files.statFile(threadId, path, origin))),
    readdirFile: async (input) =>
      at("readdirFile", input, async (path) => ({ entries: await run(files.readdirFile(threadId, path, origin)) })),
    readFileStream: async (input, options) => {
      if (options !== undefined && !Predicate.isObject(options)) {
        return invalid("readFileStream takes an options object")
      }
      const signal: unknown = options?.signal
      if (signal !== undefined && !(signal instanceof AbortSignal)) {
        return invalid("readFileStream takes signal as an AbortSignal")
      }
      return at("readFileStream", input, async (path) => {
        const opened = await run(files.openStream(threadId, path, origin))
        return opened && chunks(path, opened, signal)
      })
    },
    // Rule 18: Spindle has no image decoder, and the package documents null as "not available". The call still
    // passes the read gate that statFile passes.
    getFileThumbnail: async (input) =>
      at("getFileThumbnail", input, (path) => run(Effect.as(files.statFile(threadId, path, origin), null))),
  }
}

const fileSearches = (
  files: Context.Service.Shape<typeof FileStore>,
  threadId: string,
  { run, origin }: FileBridge,
): Pick<ThreadState, "getFileStats" | "grepFiles" | "findFiles"> => ({
  getFileStats: () => run(files.getFileStats(threadId, origin)),
  grepFiles: async (pattern) => {
    if (typeof pattern !== "string") {
      return invalid("grepFiles takes a string pattern")
    }
    let compiled: RegExp
    try {
      // oxlint-disable-next-line require-unicode-regexp -- The spec leaves the pattern dialect open, and the u flag would refuse patterns that compile today, such as \-.
      compiled = new RegExp(pattern)
    } catch (error) {
      return invalid(`grepFiles takes a valid regular expression pattern: ${describeCause(error)}`)
    }
    return run(files.grepFiles(threadId, compiled, origin))
  },
  findFiles: async (pattern) => {
    if (typeof pattern !== "string") {
      return invalid("findFiles takes a string glob pattern")
    }
    let matcher: RegExp
    try {
      matcher = globMatcher(pattern)
    } catch (error) {
      return invalid(`findFiles takes a valid glob pattern: ${describeCause(error)}`)
    }
    return { paths: await run(files.findFiles(threadId, matcher, origin)) }
  },
})

// Design note section 4: like every handle method, each method checks the handle's lifetime before its arguments, so
// an expired handle rejects with its lifetime error and never with InvalidArguments.
const checkedFirst = <T extends object>(check: () => void, methods: T): T => {
  const checked: Record<string, unknown> = {}
  for (const [key, method] of Object.entries(methods)) {
    checked[key] = async (...args: unknown[]) => {
      check()
      return method(...args)
    }
  }
  return checked as T
}

// Each method then checks its arguments before any store call.
export const fileMethods = (state: FileContext, bridge: FileBridge): Pick<ThreadState, FileMember> => {
  const files = Context.get(state.services, FileStore)
  return checkedFirst(bridge.check, {
    ...fileWrites(files, state.thread.id, bridge),
    ...fileReads(files, state.thread.id, bridge),
    ...fileSearches(files, state.thread.id, bridge),
  })
}
