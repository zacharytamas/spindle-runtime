/* oxlint-disable vitest/max-expects -- Each test here asserts several facets of one run that a spec rule groups together. */
import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { FileChunk, ThreadState, ToolDefinition } from "@standardagents/spec"
import { Array as Arr, Effect, Layer, Path } from "effect"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { z } from "zod"
import { attempt, gate, ok, project, quiet, using, usingPeer } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive, platformName } from "#platform"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { registryOf, spindleDriver } from "#runtime/test/spindle-driver.ts"
import { storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const mime = "application/octet-stream"
const text = "text/plain"
const MiB = 1024 * 1024
const utf8 = new TextEncoder()
const fullPath = `/${Arr.replicate("x".repeat(255), 15).join("/")}/${"x".repeat(252)}`

// A tool's exception becomes a tool result. Rethrow that exception to Vitest with its original stack.
const withHandle = async (context: "tool" | "at rest", check: (state: ThreadState) => Promise<void>) => {
  if (context === "at rest") {
    return using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, id) =>
      check(await session.state(id)),
    )
  }
  let finished = false
  let failure: unknown
  const probe = defineTool({
    description: "Exercise the thread file methods",
    execute: async (state: ThreadState) => {
      try {
        await check(state)
        finished = true
      } catch (error) {
        failure = error
      }
      return ok("probed")
    },
  })
  const provider = new ScriptedProvider([{ toolCalls: [{ name: "probe", arguments: {} }] }, { text: "done" }])
  await using(spindleDriver, { provider, tools: { probe } }, async (session, id) => {
    await session.send(id, "probe")
    if (failure !== undefined) {
      throw failure
    }
    expect(finished).toBe(true)
  })
}

const iterator = async (state: ThreadState, path: string, options?: { signal: AbortSignal }) => {
  const stream = await state.readFileStream(path, options)
  expect.assert(stream !== null, `expected a stream at ${path}`)
  return stream[Symbol.asyncIterator]()
}

const contexts = ["at rest", "tool"] as const

describe.each(contexts)("Thread files %s", (context) => {
  const check = (body: (state: ThreadState) => Promise<void>) => withHandle(context, body)

  it("path rules 1, 2, 4, 5: canonicalize paths and enforce UTF-8 limits without aliases", () =>
    check(async (state) => {
      const longestSegment = `${"é".repeat(127)}x`
      const longestPath = `${fullPath}xyz`
      expect(utf8.encode(longestPath)).toHaveLength(4096)
      for (const path of [`/${longestSegment}`, longestPath, "/literal\\name/🚀"]) {
        const record = await state.writeFile(`${path.slice(1)}/`, "ok", text)
        expect(record.path).toBe(path)
        await expect(state.statFile(path)).resolves.toStrictEqual(record)
      }
      const invalid: [string, RegExp][] = [
        ["a/./b", /segment|component|\./iu],
        ["../b", /segment|component|\.\./iu],
        ["/a//b", /empty|segment/iu],
        ["//a", /empty|segment/iu],
        ["/a//", /empty|segment/iu],
        ["a\0b", /NUL|zero byte|U\+0000/iu],
        ["\uD800", /surrogate|UTF-?16|well.formed/iu],
        ["a\uDFFF", /surrogate|UTF-?16|well.formed/iu],
        [`/${"é".repeat(128)}`, /255|segment.*long/iu],
        ["/".concat("x".repeat(240)).repeat(17), /is longer than 4096 UTF-8 bytes/u],
      ]
      for (const [path, reason] of invalid) {
        await expect(state.writeFile(path, "bad", text)).rejects.toThrow(reason)
      }
      expect((await state.getFileStats()).fileCount).toBe(3)
    }))

  it("path rule 3: root exists, is not counted, and cannot be replaced, removed or moved", () =>
    check(async (state) => {
      await expect(state.statFile("/")).resolves.toMatchObject({ path: "/", isDirectory: true })
      await expect(state.getFileStats()).resolves.toEqual({ fileCount: 0, directoryCount: 0, totalSize: 0 })
      const operations = [
        () => state.writeFile("/", "x", text),
        () => state.unlinkFile("/"),
        () => state.rmdirFile("/"),
        () => state.moveFile("/", "/elsewhere"),
        () => state.renameFile("/", "elsewhere"),
      ]
      for (const operation of operations) {
        await expect(operation()).rejects.toThrow(/root|directory|itself/iu)
      }
      await expect(state.readdirFile("/")).resolves.toStrictEqual({ entries: [] })
    }))

  it("rules 1–6: creation, replacement, metadata, missing parents and directory collisions", () =>
    check(async (state) => {
      const options = { metadata: { labels: ["one", "two"] }, width: 5, height: 7 }
      const first = await state.writeFile("d/image", "é", "image/png", options)
      expect(first).toMatchObject({
        path: "/d/image",
        name: "image",
        mimeType: "image/png",
        storage: "sqlite",
        size: 2,
        isDirectory: false,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
        ...options,
      })
      await expect(state.statFile("/d/image")).resolves.toStrictEqual(first)
      const dir = await state.statFile("/d")
      expect(dir).toMatchObject({ isDirectory: true, name: "d" })
      await expect(state.mkdirFile("d/")).resolves.toStrictEqual(dir)
      const leaf = await state.mkdirFile("tree/branch/leaf")
      expect(leaf).toMatchObject({ path: "/tree/branch/leaf", name: "leaf", isDirectory: true })
      await expect(state.statFile("tree/branch")).resolves.toMatchObject({ isDirectory: true })
      const replacement = await state.writeFile("d/image", "new", text)
      expect(replacement).toMatchObject({ size: 3, mimeType: text, createdAt: first.createdAt, metadata: {} })
      expect(replacement).not.toHaveProperty("width")
      expect(replacement).not.toHaveProperty("height")
      await expect(state.readFile("d/image")).resolves.toStrictEqual(utf8.encode("new").buffer)
      await expect(state.writeFile("d", "x", text)).rejects.toThrow(/directory/iu)
      await expect(state.writeFile("d/image/child", "x", text)).rejects.toThrow(/file|not a directory/iu)
      await expect(state.mkdirFile("d/image")).rejects.toThrow(/file|not a directory/iu)
    }))

  it("rules 1, 7; failure 7: copy ArrayBuffer, typed array slices and DataView before returning a promise", () =>
    check(async (state) => {
      for (const kind of ["buffer", "typed array", "data view"] as const) {
        const bytes = Uint8Array.of(0, 11, 12, 99)
        const inputs = {
          buffer: bytes.buffer,
          "typed array": bytes.subarray(1, 3),
          "data view": new DataView(bytes.buffer, 1, 2),
        }
        const data = inputs[kind]
        const expected = kind === "buffer" ? Uint8Array.of(0, 11, 12, 99) : Uint8Array.of(11, 12)
        // The spec type omits views, but Spindle accepts them at runtime.
        const writing = Reflect.apply(state.writeFile, state, [kind, data, mime])
        bytes.fill(77)
        await writing
        const read = await state.readFile(kind)
        expect.assert(read instanceof ArrayBuffer)
        expect(new Uint8Array(read)).toStrictEqual(expected)
        new Uint8Array(read).fill(55)
        await expect(state.readFile(kind)).resolves.toStrictEqual(expected.buffer)
      }
    }))

  it("rule 1: writeFile accepts an ArrayBuffer with an independent prototype", () =>
    check(async (state) => {
      const bytes = Uint8Array.of(3, 0, 255)
      Object.setPrototypeOf(bytes.buffer, Object.create(null))
      await state.writeFile("foreign", bytes.buffer, mime)
      await expect(state.readFile("foreign")).resolves.toStrictEqual(Uint8Array.of(3, 0, 255).buffer)
    }))

  it.each([
    {
      kind: "prototype-less typed array",
      makeView: (bytes: Uint8Array) => Object.setPrototypeOf(bytes.subarray(1, 3), null),
    },
    {
      kind: "typed array with shadowed byteLength",
      makeView: (bytes: Uint8Array) => Object.defineProperty(bytes.subarray(1, 3), "byteLength", { value: 1 }),
    },
    {
      kind: "DataView with shadowed byteOffset",
      makeView: (bytes: Uint8Array) =>
        Object.defineProperty(new DataView(bytes.buffer, 1, 2), "byteOffset", { value: 0 }),
    },
  ])("rule 1: writeFile preserves the bytes of a $kind", ({ makeView }) =>
    check(async (state) => {
      const view = makeView(Uint8Array.of(99, 8, 7, 42))
      await Reflect.apply(state.writeFile, state, ["view", view, mime])
      const stored = await state.readFile("view")
      expect(stored && [...new Uint8Array(stored)]).toStrictEqual([8, 7])
    }),
  )

  for (const input of ["buffer", "uint8", "dataview"]) {
    it.live(`storage rule 1: writeFile refuses oversized ${input} input before copying it`, () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const script = yield* path.fromFileUrl(new URL("../../scripts/oversized-write-probe.ts", import.meta.url))
        const spawner = yield* ChildProcessSpawner
        const command = ChildProcess.make(platformName, [
          "--conditions=spindle-source",
          script,
          "--input",
          input,
          "--context",
          context === "tool" ? "tool" : "rest",
        ])
        const { refusal, growthKiB, file } = JSON.parse(yield* spawner.string(command))
        expect(refusal).toMatch(/256\s*MiB|268435456/iu)
        expect(file).toBeNull()
        expect(growthKiB, "peak RSS growth in KiB during the refused write").toBeLessThan(128 * 1024)
      }).pipe(Effect.provide(PlatformLive)),
    )
  }

  it("rule 5: writeFile stores the options it validated and reads each getter once", () =>
    check(async (state) => {
      const reads = { width: 0, height: 0, metadata: 0 }
      await state.writeFile("image", "x", "image/png", {
        get width() {
          return ++reads.width === 1 ? 4 : -1
        },
        get height() {
          return ++reads.height === 1 ? 3 : -1
        },
        get metadata() {
          return { revision: ++reads.metadata }
        },
      })
      await expect(state.statFile("image")).resolves.toMatchObject({ width: 4, height: 3, metadata: { revision: 1 } })
      expect(reads).toStrictEqual({ width: 1, height: 1, metadata: 1 })
    }))

  it("rules 1 and 7: an empty file is stored, read and streamed as zero bytes", () =>
    check(async (state) => {
      await expect(state.writeFile("empty", "", text)).resolves.toMatchObject({ size: 0 })
      await expect(state.writeFile("empty-bytes", new ArrayBuffer(0), text)).resolves.toMatchObject({ size: 0 })
      await expect(state.readFile("empty")).resolves.toStrictEqual(new ArrayBuffer(0))
      const stream = await state.readFileStream("empty-bytes")
      expect.assert(stream, "expected a stream for a stored file")
      const chunks = []
      for await (const chunk of stream) {
        chunks.push(chunk)
      }
      expect(
        chunks.map(({ data, index, totalChunks, isLast }) => ({ size: data.byteLength, index, totalChunks, isLast })),
      ).toStrictEqual([{ size: 0, index: 0, totalChunks: 1, isLast: true }])
    }))

  it("rule 5: invalid metadata, MIME type and dimensions do not replace a valid file", () =>
    check(async (state) => {
      const original = await state.writeFile("kept", "kept", text)
      for (const options of [{ width: 0 }, { width: 1.5 }, { height: -1 }, { height: 2.5 }]) {
        await expect(state.writeFile("kept", "no", text, options)).rejects.toThrow(/width|height|dimension/iu)
      }
      await expect(state.writeFile("kept", "no", text, { metadata: { inner: [1n] } })).rejects.toThrow(/JSON|BigInt/iu)
      await expect(
        Reflect.apply(state.writeFile, state, ["kept", "no", text, { metadata: ["label"] }]),
      ).rejects.toThrow(/metadata/iu)
      await expect(state.writeFile("kept", "no", "")).rejects.toThrow(/mime/iu)
      await expect(state.statFile("kept")).resolves.toStrictEqual(original)
      await expect(state.readFile("kept")).resolves.toStrictEqual(utf8.encode("kept").buffer)
    }))

  it("rules 7–9: missing reads are empty; listings contain direct children in code-point order", () =>
    check(async (state) => {
      await expect(state.readFile("none")).resolves.toBeNull()
      await expect(state.statFile("none")).resolves.toBeNull()
      await expect(state.readdirFile("none")).resolves.toStrictEqual({ entries: [] })
      const last = await state.writeFile("d/𐀀", "é", text)
      const middle = await state.writeFile("d/\uE000", "x", text)
      await state.writeFile("d/a/nested", "hidden", text)
      const first = await state.statFile("d/a")
      await expect(state.readdirFile("d")).resolves.toStrictEqual({ entries: [first, middle, last] })
      await expect(state.readFile("d/𐀀")).resolves.toStrictEqual(utf8.encode("é").buffer)
      await expect(state.readFile("d")).rejects.toThrow(/directory/iu)
      await expect(state.readdirFile("d/𐀀")).rejects.toThrow(/file|not a directory/iu)
    }))
})

describe.each(contexts)("Thread file streams %s", (context) => {
  const check = (body: (state: ThreadState) => Promise<void>) => withHandle(context, body)

  it("rule 10: missing streams return null and a small file yields one final chunk", () =>
    check(async (state) => {
      await expect(state.readFileStream("none")).resolves.toBeNull()
      await state.writeFile("small", "é", text)
      const stream = await iterator(state, "small")
      expect((await stream.next()).value).toStrictEqual({
        data: utf8.encode("é"),
        index: 0,
        totalChunks: 1,
        isLast: true,
      })
      expect((await stream.next()).done).toBe(true)
    }))

  it("rule 10: five MiB arrive in five ordered chunks with exact bytes", () =>
    check(async (state) => {
      const bytes = new Uint8Array(5 * MiB)
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = ((i >>> 20) * 13 + (i % 251)) & 255
      }
      await state.writeFile("big", bytes.buffer, mime)
      const stream = await iterator(state, "big")
      for (let i = 0; i < 5; i++) {
        const item = await stream.next()
        expect.assert(!item.done)
        const { data, ...fields } = item.value
        expect(fields).toStrictEqual({ index: i, totalChunks: 5, isLast: i === 4 })
        expect(data).toBeInstanceOf(Uint8Array)
        expect(data).toHaveLength(MiB)
        expect(data.every((byte, n) => byte === bytes[i * MiB + n])).toBe(true)
      }
      expect((await stream.next()).done).toBe(true)
    }))

  it("rule 10: abort ends the next read without invalidating the yielded bytes", () =>
    check(async (state) => {
      const bytes = new Uint8Array(MiB + 1).fill(97)
      await state.writeFile("big", bytes.buffer, mime)
      const abort = new AbortController()
      const stream = await iterator(state, "big", { signal: abort.signal })
      const first = await stream.next()
      expect.assert(!first.done)
      abort.abort()
      expect((await stream.next()).done).toBe(true)
      expect(first.value.data).toHaveLength(MiB)
      expect(first.value.data.every((byte) => byte === 97)).toBe(true)
    }))

  it("rule 10: aborting a pending next yields no chunk", () =>
    check(async (state) => {
      await state.writeFile("small", "x", text)
      const abort = new AbortController()
      const stream = await iterator(state, "small", { signal: abort.signal })
      const pending = stream.next()
      abort.abort()
      expect((await pending).done).toBe(true)
    }))

  it.each(["replace", "move", "delete"] as const)(
    "rule 10; failure 8: %s invalidates a stream at its original path",
    (change) =>
      check(async (state) => {
        const bytes = new Uint8Array(MiB + 1).fill(53)
        await state.writeFile("big", bytes.buffer, mime)
        const stream = await iterator(state, "big")
        const first = await stream.next()
        expect.assert(!first.done)
        if (change === "replace") {
          await state.writeFile("big", bytes.buffer, mime)
        } else if (change === "move") {
          await state.moveFile("big", "elsewhere")
        } else {
          await state.unlinkFile("big")
        }
        await expect(stream.next()).rejects.toThrow(/changed while it was being read/iu)
        expect(first.value.data).toHaveLength(MiB)
        expect(first.value.data.every((byte) => byte === 53)).toBe(true)
      }),
  )

  it.each([
    ["the file", "d/big", "d/elsewhere"],
    ["its directory", "d", "elsewhere"],
  ])("rule 10; failure 8: moving %s away and back invalidates a stream", (_, from, to) =>
    check(async (state) => {
      await state.writeFile("d/big", new Uint8Array(MiB + 1).buffer, mime)
      const stream = await iterator(state, "d/big")
      expect.assert(!(await stream.next()).done)
      await state.moveFile(from, to)
      await state.moveFile(to, from)
      await expect(stream.next()).rejects.toThrow(/changed while it was being read/iu)
      const reopened = await iterator(state, "d/big")
      expect((await reopened.next()).done).toBe(false)
    }),
  )
})

describe.each(contexts)("Thread file mutations %s", (context) => {
  const check = (body: (state: ThreadState) => Promise<void>) => withHandle(context, body)

  it("rule 1: a detached buffer, or a view of one, is refused and writes nothing", () =>
    check(async (state) => {
      const buffer = new ArrayBuffer(8)
      const view = new Uint8Array(buffer)
      structuredClone(buffer, { transfer: [buffer] })
      await expect(attempt(() => state.writeFile("f", buffer, mime))).resolves.toBe("InvalidArguments")
      // @ts-expect-error The package types data as string | ArrayBuffer, and rule 1 also takes a view.
      await expect(attempt(() => state.writeFile("f", view, mime))).resolves.toBe("InvalidArguments")
      await expect(state.readdirFile("/")).resolves.toStrictEqual({ entries: [] })
    }))

  it("rules 13, 14: a move and a rename keep both timestamps", () =>
    check(async (state) => {
      const { createdAt, updatedAt } = await state.writeFile("a", "x", text)
      await expect(state.moveFile("a", "b")).resolves.toMatchObject({ createdAt, updatedAt })
      await expect(state.renameFile("b", "c")).resolves.toMatchObject({ createdAt, updatedAt })
    }))

  it("path rules: names that differ only in case or Unicode normalization are separate files", () =>
    check(async (state) => {
      const names = ["A", "a", "e\u0301", "\u00E9"]
      for (const name of names) {
        await state.writeFile(name, name, text)
      }
      const { entries } = await state.readdirFile("/")
      expect(entries.map((entry) => entry.name)).toStrictEqual(names)
    }))

  it("rules 11, 12: remove files and empty directories only; retrying a removal succeeds", () =>
    check(async (state) => {
      await state.writeFile("d/f", "kept", text)
      await expect(state.rmdirFile("d/f")).rejects.toThrow(/file|not a directory/iu)
      await expect(state.rmdirFile("d")).rejects.toThrow(/not empty|non.empty/iu)
      await expect(state.unlinkFile("d")).rejects.toThrow(/directory/iu)
      await expect(state.readFile("d/f")).resolves.toStrictEqual(utf8.encode("kept").buffer)
      await state.unlinkFile("d/f")
      await state.unlinkFile("d/f")
      await expect(state.readdirFile("d")).resolves.toStrictEqual({ entries: [] })
      await state.rmdirFile("d")
      await state.rmdirFile("d")
      await expect(state.statFile("d")).resolves.toBeNull()
    }))

  it("rules 13, 14: move and rename a subtree, creating parents and returning the new root record", () =>
    check(async (state) => {
      await state.writeFile("a/b/c", "one", text)
      await state.writeFile("a/d", "two", text)
      await state.writeFile("ab/stays", "three", text)
      const moved = await state.moveFile("a", "x/y")
      expect(moved).toMatchObject({ path: "/x/y", name: "y", isDirectory: true })
      await expect(state.statFile("x/y")).resolves.toStrictEqual(moved)
      const renamed = await state.renameFile("x/y", "z")
      expect(renamed).toMatchObject({ path: "/x/z", name: "z", isDirectory: true })
      await expect(state.statFile("x/z")).resolves.toStrictEqual(renamed)
      expect((await state.readdirFile("x/z")).entries.map((e) => [e.path, e.name])).toStrictEqual([
        ["/x/z/b", "b"],
        ["/x/z/d", "d"],
      ])
      expect((await state.readdirFile("x/z/b")).entries.map((e) => e.path)).toStrictEqual(["/x/z/b/c"])
      await expect(state.readFile("x/z/b/c")).resolves.toStrictEqual(utf8.encode("one").buffer)
      await expect(state.readFile("x/z/d")).resolves.toStrictEqual(utf8.encode("two").buffer)
      for (const old of ["a", "a/b/c", "x/y", "x/y/b"]) {
        await expect(state.statFile(old)).resolves.toBeNull()
      }
      await expect(state.readFile("ab/stays")).resolves.toStrictEqual(utf8.encode("three").buffer)
      await expect(state.renameFile("x/z/d", "f")).resolves.toMatchObject({
        path: "/x/z/f",
        name: "f",
        isDirectory: false,
      })
    }))

  it("rules 13, 14: refuse a missing source, occupied destination, self or descendant, or non-bare name", () =>
    check(async (state) => {
      await state.writeFile("d/f", "kept", text)
      await state.mkdirFile("other")
      await expect(state.moveFile("none", "dest")).rejects.toThrow(/missing|not exist|not found|no such/iu)
      await expect(state.moveFile("d/f", "other")).rejects.toThrow(/already exists|destination.*exists/iu)
      await expect(state.moveFile("d", "d")).rejects.toThrow(/itself|same|already exists/iu)
      await expect(state.moveFile("d", "d/subtree")).rejects.toThrow(/itself|inside|descendant|below/iu)
      await expect(state.renameFile("d/f", "a/b")).rejects.toThrow(/separator|segment|bare|slash|\//iu)
      await expect(state.statFile("d/subtree")).resolves.toBeNull()
      await expect(state.readFile("d/f")).resolves.toStrictEqual(utf8.encode("kept").buffer)
    }))

  it("rule 13; path rule 5: a legal destination with an overlong rewritten child leaves both trees untouched", () =>
    check(async (state) => {
      await state.writeFile("src/file", "original", text)
      expect(utf8.encode(fullPath)).toHaveLength(4093)
      await expect(state.moveFile("src", fullPath)).rejects.toThrow(/4096|path.*long/iu)
      expect((await state.readdirFile("/")).entries.map((e) => e.name)).toStrictEqual(["src"])
      await expect(state.readFile("src/file")).resolves.toStrictEqual(utf8.encode("original").buffer)
    }))
})

describe.each(contexts)("Thread file searches %s", (context) => {
  const check = (body: (state: ThreadState) => Promise<void>) => withHandle(context, body)

  it("rule 15: glob wildcards, brackets and alternatives match sorted file paths, including dotfiles", () =>
    check(async (state) => {
      for (const path of ["d/b.txt", "d/.x.txt", "d/deep/a.txt", "d/ac.txt", "d/a.txt"]) {
        await state.writeFile(path, "x", text)
      }
      await state.mkdirFile("d/dir.txt")
      const direct = ["/d/.x.txt", "/d/a.txt", "/d/ac.txt", "/d/b.txt"]
      const cases: [string, string[]][] = [
        ["d/*.txt", direct],
        ["/d/*.txt", direct],
        ["**/*.txt", [...direct, "/d/deep/a.txt"]],
        ["d/?.txt", ["/d/a.txt", "/d/b.txt"]],
        ["d/[ab].txt", ["/d/a.txt", "/d/b.txt"]],
        ["d/{ac,b}.txt", ["/d/ac.txt", "/d/b.txt"]],
      ]
      for (const [glob, paths] of cases) {
        await expect(state.findFiles(glob), glob).resolves.toStrictEqual({ paths })
      }
    }))

  it("rule 15: braces without a top-level comma and unclosed braces are literal", () =>
    check(async (state) => {
      for (const path of ["name", "{name}", "{open", "{ax}", "{ay}"]) {
        await state.writeFile(path, "x", text)
      }
      await expect(state.findFiles("{name}")).resolves.toStrictEqual({ paths: ["/{name}"] })
      await expect(state.findFiles("{open")).resolves.toStrictEqual({ paths: ["/{open"] })
      await expect(state.findFiles("{a{x,y}}")).resolves.toStrictEqual({ paths: ["/{ax}", "/{ay}"] })
    }))

  it("rule 15: a leading ] is a bracket member, and an unclosed negated bracket is literal", () =>
    check(async (state) => {
      for (const path of ["a", "b", "[!]", "[^]", "]a"]) {
        await state.writeFile(path, "x", text)
      }
      expect((await state.findFiles("[!]")).paths).toStrictEqual(["/[!]"])
      expect((await state.findFiles("[^]")).paths).toStrictEqual(["/[^]"])
      expect((await state.findFiles("[]a]")).paths).toStrictEqual(["/a"])
    }))

  it.each([
    { glob: "[a\\-c]", files: ["-", "a", "b", "c"], paths: ["/-", "/a", "/c"] },
    { glob: "[a\\]b]", files: ["a", "]", "b", "ab]"], paths: ["/]", "/a", "/b"] },
    { glob: "\\💾", files: ["💾", "\\💾"], paths: ["/💾"] },
  ])("rule 15: findFiles treats the escape in $glob literally", ({ glob, files, paths }) =>
    check(async (state) => {
      for (const path of files) {
        await state.writeFile(path, "x", text)
      }
      expect((await state.findFiles(glob)).paths).toStrictEqual(paths)
    }),
  )

  it("rule 15: shell bracket expressions recognize POSIX character classes", () =>
    check(async (state) => {
      for (const path of [" ", "!", "5", "F", "G", "a", "z"]) {
        await state.writeFile(path, "x", text)
      }
      const cases = {
        digit: ["/5"],
        alpha: ["/F", "/G", "/a", "/z"],
        alnum: ["/5", "/F", "/G", "/a", "/z"],
        upper: ["/F", "/G"],
        lower: ["/a", "/z"],
        space: ["/ "],
        punct: ["/!"],
        xdigit: ["/5", "/F", "/a"],
      }
      for (const [name, paths] of Object.entries(cases)) {
        await expect(state.findFiles(`[[:${name}:]]`), name).resolves.toStrictEqual({ paths })
      }
      await expect(state.findFiles("[z[:digit:]]")).resolves.toStrictEqual({ paths: ["/5", "/z"] })
    }))

  it("rule 15: recursive wildcards match names that hold a line terminator", () =>
    check(async (state) => {
      await state.writeFile("/a\nb/file.txt", "x", text)
      await state.writeFile("/c\u2028d", "x", text)
      await expect(state.findFiles("**/*.txt")).resolves.toStrictEqual({ paths: ["/a\nb/file.txt"] })
      await expect(state.findFiles("**")).resolves.toStrictEqual({ paths: ["/a\nb/file.txt", "/c\u2028d"] })
    }))

  it("rule 16: grep matches UTF-8 bytes regardless of MIME, skips undecodable files and reports CRLF line numbers", () =>
    check(async (state) => {
      await state.writeFile("z", "first\r\nerr\r\nthird\r\nerror\r\n", mime)
      await state.writeFile("a", "error", text)
      await state.writeFile("bad", Uint8Array.of(101, 114, 114, 10, 255).buffer, text)
      await expect(state.grepFiles("[")).rejects.toThrow(/pattern|regex|regular expression|unterminated/iu)
      await expect(state.grepFiles("^err(or)?$")).resolves.toStrictEqual([
        { path: "/a", matches: [{ line: 1, content: "error" }] },
        {
          path: "/z",
          matches: [
            { line: 2, content: "err" },
            { line: 4, content: "error" },
          ],
        },
      ])
      await expect(state.grepFiles("absent")).resolves.toStrictEqual([])
    }))

  it("rules 17, 18: stats total actual bytes and exclude the root; stored images have no thumbnail", () =>
    check(async (state) => {
      await state.writeFile("d/img", Uint8Array.of(1, 2, 3).buffer, "image/png", { width: 1, height: 1 })
      await state.writeFile("d/n/text", "é", text)
      await state.mkdirFile("empty")
      await expect(state.getFileStats()).resolves.toEqual({ fileCount: 2, directoryCount: 3, totalSize: 5 })
      await expect(state.getFileThumbnail("d/img")).resolves.toBeNull()
    }))
})

describe("Thread file ownership", () => {
  it("section 4: an expired tool handle checks its lifetime before file arguments", async () => {
    let retained: ThreadState | undefined
    await withHandle("tool", async (state) => {
      retained = state
    })
    expect.assert(retained !== undefined)
    const state = retained
    for (const call of [
      () => state.statFile(".."),
      () => state.writeFile("p", "x", ""),
      () => state.renameFile("p", "a/b"),
      () => state.grepFiles("["),
    ]) {
      await expect(attempt(call)).resolves.toBe("HandleExpired")
    }
  })

  it("rule 18: a superseded tool cannot read thumbnails", async () => {
    const entered = gate()
    const release = gate()
    const results: string[] = []
    const holder = defineTool({
      description: "Read after peer recovery",
      execute: async (state: ThreadState) => {
        entered.release()
        await release.opened
        results.push(await attempt(() => state.statFile("p")), await attempt(() => state.getFileThumbnail("p")))
        return ok("done")
      },
    })
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "holder", arguments: {} }] }, { text: "done" }])
    await usingPeer(spindleDriver, { provider, tools: { holder } }, async (session, id, peer) => {
      const running = quiet(session.send(id, "go"))
      try {
        await entered.opened
        await peer.forceRecover(id)
      } finally {
        release.release()
        await running
      }
      expect(results).toStrictEqual(["FlowEnded", "FlowEnded"])
    })
  })

  it("rule 10; failure 8: an iterator opened by a tool refuses its next step after the handle expires", async () => {
    let saved: AsyncIterator<FileChunk> | undefined
    const probe = defineTool({
      description: "Retain a partially consumed file stream",
      execute: async (state: ThreadState) => {
        const stream = await iterator(state, "big")
        await stream.next()
        saved = stream
        return ok("saved")
      },
    })
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "probe", arguments: {} }] }, { text: "done" }])
    await using(spindleDriver, { provider, tools: { probe } }, async (session, id) => {
      const rest = await session.state(id)
      await rest.writeFile("big", new ArrayBuffer(MiB + 1), mime)
      await session.send(id, "begin reading")
      expect.assert(saved !== undefined)
      const retained = saved
      await expect(attempt(() => retained.next())).resolves.toBe("HandleExpired")
    })
  })

  it("rules 1, 7; failures 3, 4: an at-rest handle may write during a flow; a superseded tool may not", async () => {
    const entered = gate()
    const release = gate()
    let result: string | undefined
    const holder = defineTool({
      description: "Write only after the other session has taken the thread",
      execute: async (state: ThreadState) => {
        entered.release()
        await release.opened
        result = await attempt(() => state.writeFile("stale", "bad", text))
        return ok("done")
      },
    })
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "holder", arguments: {} }] }, { text: "done" }])
    await usingPeer(spindleDriver, { provider, tools: { holder } }, async (session, id, peer) => {
      const rest = await peer.state(id)
      const running = quiet(session.send(id, "go"))
      try {
        await entered.opened
        await rest.writeFile("rest", "kept", text)
        await peer.forceRecover(id)
      } finally {
        release.release()
        await running
      }
      expect(result).toBe("FlowEnded")
      await expect(rest.statFile("stale")).resolves.toBeNull()
      await expect(rest.readFile("rest")).resolves.toStrictEqual(utf8.encode("kept").buffer)
    })
  })

  it("rules 1, 7; failure 4: terminated threads stay readable but a new write is fenced", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, id) => {
      const rest = await session.state(id)
      await rest.writeFile("p", "original", text)
      await rest.terminate()
      const after = await session.state(id)
      await expect(attempt(() => after.writeFile("p", "changed", text))).resolves.toBe("ThreadTerminated")
      await expect(after.readFile("p")).resolves.toStrictEqual(utf8.encode("original").buffer)
    })
  })

  it("rules 7, 9, 15–17; failure 10: the same path in two threads has isolated bytes, listings, searches and stats", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, id) => {
      const a = await session.state(id)
      const b = await session.state(await session.createThread("assistant"))
      await a.writeFile("same", "thread A", text)
      await b.writeFile("same", "thread B", text)
      await a.writeFile("only/a", "private", text)
      await expect(a.readFile("same")).resolves.toStrictEqual(utf8.encode("thread A").buffer)
      await expect(b.readFile("same")).resolves.toStrictEqual(utf8.encode("thread B").buffer)
      await expect(b.statFile("only/a")).resolves.toBeNull()
      expect((await b.readdirFile("/")).entries.map((e) => e.name)).toStrictEqual(["same"])
      await expect(b.findFiles("only/*")).resolves.toStrictEqual({ paths: [] })
      await expect(b.grepFiles("private")).resolves.toStrictEqual([])
      await expect(b.getFileStats()).resolves.toEqual({ fileCount: 1, directoryCount: 0, totalSize: 8 })
      await b.unlinkFile("same")
      await expect(a.readFile("same")).resolves.toStrictEqual(utf8.encode("thread A").buffer)
    })
  })

  it.effect(
    "rules 1, 7, 8; curated item 1: a tool reads another execution's persisted file after reopening the database",
    () =>
      withDatabaseFile((filename) => {
        const path = "/saved/report"
        const bytes = Uint8Array.of(19, 0, 226, 255)
        const runtime = (probe: ToolDefinition) => {
          const provider = new ScriptedProvider([{ toolCalls: [{ name: "probe", arguments: {} }] }, { text: "done" }])
          return Layer.merge(
            registryOf(project({ provider, tools: { probe } })),
            Layer.provideMerge(supervisorLayer(), storeAt(filename)),
          )
        }
        const writer = defineTool({
          description: "Save report",
          execute: async (state: ThreadState) => {
            await state.writeFile(path, bytes.buffer, mime, { metadata: { edition: 2 } })
            return ok("saved")
          },
        })
        let seen: ArrayBuffer | null | undefined
        const reader = defineTool({
          description: "Read saved report",
          execute: async (state: ThreadState) => {
            seen = await state.readFile(path)
            return ok("read")
          },
        })
        return Effect.gen(function* () {
          const id = yield* Effect.gen(function* () {
            const thread = yield* createThread("assistant")
            yield* sendMessage(thread.id, "write")
            return thread.id
          }).pipe(Effect.provide(runtime(writer)))
          yield* Effect.gen(function* () {
            yield* sendMessage(id, "read")
            const rest = yield* stateAtRest(id)
            expect(yield* Effect.promise(() => rest.statFile(path))).toMatchObject({
              path,
              size: 4,
              metadata: { edition: 2 },
            })
            expect(seen).toStrictEqual(bytes.buffer)
          }).pipe(Effect.provide(runtime(reader)))
        })
      }),
  )

  it("path rule 2; failure 10: a path supplied by the model cannot escape through a tool call", async () => {
    let refusal: string | undefined
    const write = defineTool({
      description: "Write at the requested path",
      args: z.object({ path: z.string() }),
      execute: async (state: ThreadState, args: { path: string }) => {
        refusal = await attempt(() => state.writeFile(args.path, "bad", text))
        return ok("checked")
      },
    })
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "write", arguments: { path: "../outside" } }] },
      { text: "done" },
    ])
    await using(spindleDriver, { provider, tools: { write } }, async (session, id) => {
      await session.send(id, "write")
      expect(refusal).toBe("InvalidArguments")
      await expect((await session.state(id)).readdirFile("/")).resolves.toStrictEqual({ entries: [] })
    })
  })
})
