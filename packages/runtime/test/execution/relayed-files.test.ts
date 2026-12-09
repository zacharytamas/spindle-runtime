import { expect, it } from "@effect/vitest"
import type { ThreadState } from "@standardagents/spec"
import { Effect, Function } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt } from "#conformance/scenarios/harness.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import {
  classify,
  family,
  holdingConnection,
  secret,
  withExpiredChild,
} from "#runtime/test/execution/relayed-write-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const methods = ["writeFile", "mkdirFile", "unlinkFile", "rmdirFile", "moveFile", "renameFile"] as const
type Method = (typeof methods)[number]

const write = (state: ThreadState, path: string) => state.writeFile(path, "payload", "text/plain")
const prepare = async (target: ThreadState, method: Method, path: string) => {
  if (method === "rmdirFile") {
    await target.mkdirFile(path)
  }
  if (["unlinkFile", "moveFile", "renameFile"].includes(method)) {
    await write(target, path)
  }
}
const apply = (handle: ThreadState, method: Method, path: string, to = "renamed") => {
  switch (method) {
    case "writeFile": {
      return write(handle, path)
    }
    case "mkdirFile": {
      return handle.mkdirFile(path)
    }
    case "unlinkFile": {
      return handle.unlinkFile(path)
    }
    case "rmdirFile": {
      return handle.rmdirFile(path)
    }
    case "moveFile": {
      return handle.moveFile(path, `/${to}`)
    }
    case "renameFile": {
      return handle.renameFile(path, to)
    }
    default: {
      return Function.absurd<never>(method)
    }
  }
}
const files = SqlClient.use((sql) => sql`SELECT * FROM files ORDER BY thread_id,path`)

for (const method of methods) {
  it.effect(`C22: ${method} changes only the child tree and only while the chain holds`, () => {
    const env = withExpiredChild()
    return Effect.gen(function* () {
      const { live, expired, own, root } = yield* env.handles
      yield* Effect.promise(() => prepare(own, method, "/entry"))
      const before = yield* files
      const late = yield* Effect.promise(() => attempt(() => apply(expired, method, "/entry")))
      expect(yield* files).toStrictEqual(before)
      const active = yield* Effect.promise(() => attempt(() => apply(live, method, "/entry")))
      expect([late, active]).toStrictEqual(["HandleExpired", "done"])
      yield* Effect.promise(async () => {
        const moved = method === "moveFile" || method === "renameFile"
        const original = await own.statFile("/entry")
        if (method === "mkdirFile") {
          expect(original).toMatchObject({ isDirectory: true })
        } else if (method !== "writeFile") {
          expect(original).toBeNull()
        }
        if (method === "writeFile" || moved) {
          const bytes = await own.readFile(moved ? "/renamed" : "/entry")
          expect.assert(bytes)
          expect(new TextDecoder().decode(bytes)).toBe("payload")
        }
        await expect(root.statFile("/entry")).resolves.toBeNull()
        await expect(root.statFile("/renamed")).resolves.toBeNull()
      })
    }).pipe(Effect.provide(env.layer))
  })
}

it.effect("C36: every file mutator refuses a classified path before changing any row", () =>
  Effect.gen(function* () {
    const { root, live, own } = yield* family
    yield* Effect.promise(() => classify(root))
    for (const method of methods) {
      const safe = `/plain-${method}`
      const unsafe = `/${secret}-${method}`
      yield* Effect.promise(async () => {
        await prepare(own, method, safe)
        await prepare(own, method, unsafe)
      })
      const before = yield* files
      const refused = yield* Effect.promise(() => attempt(() => apply(live, method, unsafe, `bad-${method}`)))
      expect(yield* files, method).toStrictEqual(before)
      const accepted = yield* Effect.promise(() => attempt(() => apply(live, method, safe, `ok-${method}`)))
      expect.soft([refused, accepted], method).toEqual(["SecretInValue", "done"])
    }
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: moveFile and renameFile refuse classified destination identifiers", () =>
  Effect.gen(function* () {
    const { root, live, own } = yield* family
    yield* Effect.promise(() => classify(root))
    for (const method of ["moveFile", "renameFile"] as const) {
      const path = `/${method}`
      yield* Effect.promise(() => write(own, path))
      const before = yield* files
      const refused = yield* Effect.promise(() => attempt(() => apply(live, method, path, `new-${secret}`)))
      expect(yield* files).toStrictEqual(before)
      const accepted = yield* Effect.promise(() => attempt(() => apply(live, method, path, `public-${method}`)))
      expect.soft([refused, accepted], method).toEqual(["SecretInValue", "done"])
    }
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: writeFile checks the canonical path and moveFile checks rewritten descendants", () =>
  Effect.gen(function* () {
    const { root, live, own } = yield* family
    yield* Effect.promise(async () => {
      await write(own, "/source/leaf")
      await classify(root, "/private-path")
      await root.setEnv("REWRITTEN", "folder/leaf", { type: "secret" })
    })
    const before = yield* files
    const refused = yield* Effect.promise(async () => [
      await attempt(() => write(live, "private-path")),
      await attempt(() => live.moveFile("/source", "/new/folder")),
    ])
    expect(yield* files).toStrictEqual(before)
    const safe = yield* Effect.promise(async () => [
      await attempt(() => write(live, "public-path")),
      await attempt(() => live.moveFile("/source", "/new/other")),
    ])
    expect([refused, safe]).toStrictEqual([
      ["SecretInValue", "SecretInValue"],
      ["done", "done"],
    ])
    expect(yield* Effect.promise(() => own.statFile("/new/other/leaf"))).toMatchObject({ size: 7 })
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C22: writeFile refuses classified text, bytes, metadata and MIME type", () =>
  Effect.gen(function* () {
    const { live, own, root } = yield* family
    yield* Effect.promise(() => classify(root))
    const before = yield* files
    const outcomes = yield* Effect.promise(async () => [
      await attempt(() => live.writeFile("/text", `x${secret}`, "text/plain")),
      await attempt(() => live.writeFile("/bytes", new TextEncoder().encode(`x${secret}`).buffer, "text/plain")),
      await attempt(() => live.writeFile("/metadata", "public", "text/plain", { metadata: { nested: [secret] } })),
      await attempt(() => live.writeFile("/mime", "public", `text/x-${secret}`)),
    ])
    expect(yield* files).toStrictEqual(before)
    const safe = yield* Effect.promise(() => attempt(() => write(live, "/safe")))
    expect([...outcomes, safe]).toStrictEqual([
      "SecretInValue",
      "SecretInValue",
      "SecretInValue",
      "SecretInValue",
      "done",
    ])
    expect(yield* Effect.promise(() => own.statFile("/safe"))).toMatchObject({ size: 7 })
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: writeFile takes the bytes and metadata before waiting for the connection", () =>
  Effect.gen(function* () {
    const { live, own } = yield* family
    const bytes = new Uint8Array([1, 2, 3])
    const metadata = { version: { number: 1 } }
    const { written } = yield* holdingConnection(
      Effect.sync(() => {
        const written = attempt(() => live.writeFile("/copy", bytes.buffer, "application/octet-stream", { metadata }))
        bytes.fill(9)
        metadata.version.number = 2
        return { written }
      }),
    )
    expect(yield* Effect.promise(() => written)).toBe("done")
    const copy = yield* Effect.promise(() => own.readFile("/copy"))
    expect.assert(copy)
    expect([...new Uint8Array(copy)]).toStrictEqual([1, 2, 3])
    expect(yield* Effect.promise(() => own.statFile("/copy"))).toMatchObject({ metadata: { version: { number: 1 } } })
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: writeFile refuses bytes classified by a second writer while the gate is held", () =>
  withDatabaseFile((filename) => {
    const { setup } = treeSetup()
    return Effect.gen(function* () {
      const { id, live, own } = yield* family
      const { rejected, accepted } = yield* holdingConnection(
        Effect.gen(function* () {
          const rejected = attempt(() => live.writeFile("/late", new TextEncoder().encode(secret).buffer, "text/plain"))
          const accepted = attempt(() => write(live, "/public"))
          yield* Effect.flatMap(stateAtRest(id), (writer) => Effect.promise(() => classify(writer))).pipe(
            Effect.provide(makeLayer(setup, { filename })),
          )
          return { rejected, accepted }
        }),
      )
      expect(yield* Effect.promise(() => Promise.all([rejected, accepted]))).toStrictEqual(["SecretInValue", "done"])
      expect(yield* Effect.promise(() => own.statFile("/late"))).toBeNull()
      expect(yield* Effect.promise(() => own.statFile("/public"))).toMatchObject({ size: 7 })
    }).pipe(Effect.provide(makeLayer(setup, { filename })))
  }),
)

// Fix round 1, R2: a path as the caller supplied it is an identifier as much as its canonical form. A value that ends in
// / is held only by the supplied path, which must not select and change its canonical target.
it.effect("C36: every file mutator refuses a path whose supplied form alone holds a classified value", () =>
  Effect.gen(function* () {
    const { root, live, own } = yield* family
    yield* Effect.promise(() => classify(root, `${secret}/`))
    for (const method of methods) {
      const safe = `/plain-${method}`
      const target = `/${method}-${secret}`
      yield* Effect.promise(async () => {
        await prepare(own, method, safe)
        await prepare(own, method, target)
      })
      const before = yield* files
      const refused = yield* Effect.promise(() => attempt(() => apply(live, method, `${target}/`, `bad-${method}`)))
      expect(yield* files, method).toStrictEqual(before)
      const accepted = yield* Effect.promise(() => attempt(() => apply(live, method, safe, `ok-${method}`)))
      expect.soft([refused, accepted], method).toEqual(["SecretInValue", "done"])
    }
    yield* Effect.promise(() => write(own, "/moved"))
    const before = yield* files
    const destination = yield* Effect.promise(() => attempt(() => live.moveFile("/moved", `/to-${secret}/`)))
    expect(yield* files).toStrictEqual(before)
    expect(destination).toBe("SecretInValue")
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 1, R3: what the call took decides the write, a failure to encode or size included. A caller that repairs its
// metadata or transfers its buffer after the call changes nothing.
it.effect("C36: writeFile keeps a metadata encoding failure taken at the call", () =>
  Effect.gen(function* () {
    const { live, own } = yield* family
    const metadata: Record<string, unknown> = { revision: 1n }
    const { pending } = yield* holdingConnection(
      Effect.sync(() => {
        const pending = attempt(() => live.writeFile("/review", "demo", "text/plain", { metadata }))
        metadata.revision = 2
        return { pending }
      }),
    )
    const outcome = yield* Effect.promise(() => pending)
    const safe = yield* Effect.promise(() => attempt(() => live.writeFile("/safe", "demo", "text/plain", { metadata })))
    expect([outcome, safe]).toStrictEqual(["ValueNotJson", "done"])
    expect(yield* Effect.promise(() => own.statFile("/review"))).toBeNull()
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 2, R5: what a relayed member tells its caller is checked like what it stores, a failure taken at the call
// included. A key that only the target classifies is refused with SecretInValue and never shown, through writeFile and
// through setValue alike.
it.effect("C36: a relayed failure that would show a value only the target classifies is refused", () =>
  Effect.gen(function* () {
    const { own, live } = yield* family
    yield* Effect.promise(() => classify(own, "revision"))
    const told = (call: () => Promise<unknown>) =>
      call().then(
        () => "done",
        (error: { readonly _tag: string; readonly message: string }) => [
          error._tag,
          error.message.includes("revision"),
        ],
      )
    const outcomes = yield* Effect.promise(async () => [
      await told(() => live.writeFile("/review", "demo", "text/plain", { metadata: { revision: 1n } })),
      await told(() => live.setValue("revision", 1n)),
    ])
    expect(outcomes).toStrictEqual([
      ["SecretInValue", false],
      ["SecretInValue", false],
    ])
    expect(yield* Effect.promise(() => own.statFile("/review"))).toBeNull()
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("C36: writeFile keeps an oversized buffer's refusal when the caller transfers it after the call", () =>
  Effect.gen(function* () {
    const { live, own } = yield* family
    const bytes = new ArrayBuffer(256 * 1024 * 1024 + 1)
    const { pending } = yield* holdingConnection(
      Effect.sync(() => {
        const pending = attempt(() => live.writeFile("/oversized", bytes, "application/octet-stream"))
        structuredClone(bytes, { transfer: [bytes] })
        return { pending }
      }),
    )
    const outcome = yield* Effect.promise(() => pending)
    const safe = yield* Effect.promise(() => attempt(() => live.writeFile("/small", new ArrayBuffer(1), "text/plain")))
    expect([outcome, safe]).toStrictEqual(["FileRefused", "done"])
    expect(yield* Effect.promise(() => own.statFile("/oversized"))).toBeNull()
  }).pipe(Effect.provide(treeSetup().layer)),
)

// Fix round 1, R3: a check reads what storage keeps. The bytes keep a leading U+FEFF, and a stored MIME type has U+FFFD
// in place of each lone surrogate.
it.effect("C36: writeFile checks the bytes and MIME type in the form the store keeps", () =>
  Effect.gen(function* () {
    const { root, live, own } = yield* family
    const marked = "﻿marked-secret-5521"
    const replaced = "mime-secret-�-7730"
    yield* Effect.promise(async () => {
      await classify(root, marked)
      await root.setEnv("REPLACED", replaced, { type: "secret" })
    })
    const before = yield* files
    const refused = yield* Effect.promise(async () => [
      await attempt(() => live.writeFile("/marked", new TextEncoder().encode(marked).buffer, "text/plain")),
      await attempt(() => live.writeFile("/replaced", "public", "text/x-mime-secret-\uD800-7730")),
    ])
    expect(yield* files).toStrictEqual(before)
    const safe = yield* Effect.promise(() => attempt(() => live.writeFile("/safe", "﻿public", "text/x-\uD800")))
    expect([...refused, safe]).toStrictEqual(["SecretInValue", "SecretInValue", "done"])
    expect(yield* Effect.promise(() => own.statFile("/safe"))).toMatchObject({ mimeType: "text/x-�" })
  }).pipe(Effect.provide(treeSetup().layer)),
)
