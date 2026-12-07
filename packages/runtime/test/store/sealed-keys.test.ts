import { describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Layer, Result } from "effect"
import { Command } from "effect/cli"
import { platformName } from "#platform"
import { spindle } from "#runtime/cli/main.ts"
import { openDatabase } from "#runtime/cli/shared.ts"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { storeProbe } from "#runtime/test/cli/processes.ts"
import { startupOnly } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import {
  direct,
  fromFile,
  opened,
  randomKey,
  raw,
  referenceKeyId,
  seed,
  settings,
} from "#runtime/test/store/sealed-fixtures.ts"
import { launch } from "#runtime/test/store/sealed-process-fixtures.ts"

const noncanonical = (key: string) => {
  // A 32-byte key ends with one '=' and two zero pad bits. Set one ignored bit.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  const index = alphabet.indexOf(key.charAt(key.length - 2))
  const alias = `${key.slice(0, -2)}${alphabet.charAt(index | 1)}=`
  expect(atob(alias)).toBe(atob(key))
  return alias
}

describe("file database key settings", () => {
  for (const [label, value] of [
    ["both key settings", (key: string, file: string) => settings(key, file)],
    ["nonzero base64 pad bits", (key: string) => settings(noncanonical(key))],
    ["missing base64 padding", (key: string) => settings(key.slice(0, -1))],
    ["a 31-byte key", () => settings(randomKey(31))],
    ["a 33-byte key", () => settings(randomKey(33))],
    ["a key file ending in two newlines", (_key: string, file: string) => settings(undefined, file)],
  ] as const) {
    it.effect(`refuses ${label} before creating the schema`, () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const key = randomKey()
          const fs = yield* FileSystem.FileSystem
          const file = `${db}.key`
          yield* fs.writeFileString(file, label.includes("two newlines") ? `${key}\n\n` : key)
          const config = value(key, file)
          const result = yield* Effect.result(ThreadStore.pipe(Effect.provide(openDatabase(db, config))))
          expect(result._tag, "opening with invalid settings").toBe("Failure")
          if (Result.isFailure(result)) {
            expect(result.failure._tag).toBe("InvalidEncryptionKey")
            const inline = config.get(direct)
            if (inline && Result.isSuccess(inline) && inline.success)
              expect(result.failure.message).not.toContain(inline.success)
            expect(result.failure.message).not.toContain(key)
          }
          if (yield* fs.exists(db))
            expect(yield* raw(db, (sql) => sql`SELECT name FROM sqlite_schema WHERE name='threads'`)).toEqual([])
        }),
      ),
    )
  }
})

describe("key file binding", () => {
  it.effect("a key file with one newline and its inline key reopen the same binding from startup settings", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey()
        const fs = yield* FileSystem.FileSystem
        const file = `${db}.key`
        yield* fs.writeFileString(file, `${key}\n`)
        const provider = startupOnly({ [fromFile]: file })
        const snapshot = yield* takeSnapshot([]).pipe(Effect.provide(ConfigProvider.layer(provider.config)))
        provider.close()
        const id = yield* seed("sealed fixture").pipe(
          Effect.provide(
            openDatabase(db, snapshot.settings).pipe(Layer.provideMerge(ConfigProvider.layer(provider.config))),
          ),
        )
        expect(provider.startup.sort()).toEqual([direct, fromFile].sort())
        expect(provider.late).toEqual([])
        const row = yield* ThreadStore.use((s) => s.getEnv(id, "TOKEN")).pipe(Effect.provide(opened(db, key)))
        expect(row?.value).toBe("sealed fixture")
        const tables = yield* raw(db, (sql) => sql`SELECT name FROM sqlite_schema WHERE name='binding'`)
        expect(tables, "file key must bind the database").toEqual([{ name: "binding" }])
        expect(yield* raw(db, (sql) => sql`SELECT key_id FROM binding`)).toEqual([
          { key_id: yield* Effect.promise(() => referenceKeyId(key)) },
        ])
      }),
    ),
  )
})

describe("CLI startup settings", () => {
  it.live(
    "spindle run binds its file to the registry snapshot after exactly one read of each private setting",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const key = randomKey()
          const config = startupOnly({ [direct]: key })
          const dir = new URL("../../../conformance/fixtures/step-loop", import.meta.url).pathname
          yield* Command.runWith(spindle, { version: "test" })([
            "run",
            "assistant",
            "-m",
            "hello",
            "--dir",
            dir,
            "--script",
            `${dir}/scripts/text-reply.json`,
            "--db",
            db,
          ]).pipe(Effect.provide(ConfigProvider.layer(config.config)))
          expect(config.startup.filter((name) => [direct, fromFile].includes(name)).sort()).toEqual(
            [direct, fromFile].sort(),
          )
          const tables = yield* raw(db, (sql) => sql`SELECT name FROM sqlite_schema WHERE name='binding'`)
          expect(tables, "run must bind the file to its startup key").toEqual([{ name: "binding" }])
          expect(yield* raw(db, (sql) => sql`SELECT key_id FROM binding`)).toEqual([
            { key_id: yield* Effect.promise(() => referenceKeyId(key)) },
          ])
        }),
      ),
    10000,
  )
})

// Audit fix round 1, findings 3 and 5: a real `spindle status` reads the two settings from its own environment.
const cli = new URL("../../src/cli/main.ts", import.meta.url).pathname
const status = (db: string, key: string | undefined, file: string | undefined) =>
  launch(platformName, cli, ["status", "missing", "--db", db], key, file)
const refusedBeforeSchema = (db: string, result: Effect.Success<ReturnType<typeof status>>) =>
  Effect.gen(function* () {
    expect(result.code, result.err).not.toBe(0)
    expect(result.err).toMatch(/encryption key/i)
    if (yield* FileSystem.FileSystem.use((fs) => fs.exists(db)))
      expect(yield* raw(db, (sql) => sql`SELECT name FROM sqlite_schema WHERE name='threads'`)).toEqual([])
  })

describe("key settings at command startup", () => {
  it.live(
    "a key pasted into the key file setting is named in no refusal",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const pasted = randomKey()
          const result = yield* status(db, undefined, pasted)
          yield* refusedBeforeSchema(db, result)
          expect(result.err).toContain(fromFile)
          expect(result.out + result.err).not.toContain(pasted)
          const refused = yield* Effect.flip(
            ThreadStore.pipe(Effect.provide(openDatabase(db, settings(undefined, pasted)))),
          )
          expect(refused._tag).toBe("InvalidEncryptionKey")
          for (const text of [refused.message, String(refused), JSON.stringify(refused)])
            expect(text).not.toContain(pasted)
        }),
      ),
    15000,
  )

  it.live(
    "a key file that starts with a UTF-8 byte order mark refuses to start",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const key = randomKey()
          const file = `${db}.key`
          yield* FileSystem.FileSystem.use((fs) => fs.writeFileString(file, `\uFEFF${key}\n`))
          const result = yield* status(db, undefined, file)
          yield* refusedBeforeSchema(db, result)
          expect(result.out + result.err).not.toContain(key)
        }),
      ),
    15000,
  )

  it.live(
    "an empty key file setting beside an inline key refuses as both set",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const key = randomKey()
          const result = yield* status(db, key, "")
          yield* refusedBeforeSchema(db, result)
          expect(result.err).toContain(`set ${direct} or ${fromFile}, not both`)
          expect(result.out + result.err).not.toContain(key)
        }),
      ),
    15000,
  )

  // Quality review finding 2: a probe reads the two settings as a command does. Bun prints a tagged error's stack without
  // its message, so the test reads the exit code and the schema, not the reason.
  it.live(
    "a store probe refuses an empty key file setting beside an inline key, as the command does",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const result = yield* launch(platformName, storeProbe, ["write", "--db", db], randomKey(), "")
          expect(result.code, result.err).not.toBe(0)
          expect(yield* raw(db, (sql) => sql`SELECT name FROM sqlite_schema`)).toEqual([])
        }),
      ),
    15000,
  )
})
