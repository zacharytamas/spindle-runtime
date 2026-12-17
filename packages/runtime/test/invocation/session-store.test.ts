import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, FileSystem, Path } from "effect"
import { PlatformLive, platformName } from "#platform"
import { createSessionStore, openSessionStore } from "#runtime/invocation/session-store.ts"
import type { SessionHost } from "#runtime/invocation/session-store.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { ProjectBinding } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import type { PeerRequest } from "#runtime/test/invocation/session-store-peer.ts"
import { user } from "#runtime/test/store/contract-fixtures.ts"
import { randomKey, raw, settings } from "#runtime/test/store/sealed-fixtures.ts"
import { launch } from "#runtime/test/store/sealed-process-fixtures.ts"

const peer = new URL("session-store-peer.ts", import.meta.url).pathname

const tool = (project: string): ToolRegistration => ({
  project,
  agent: "assistant",
  input: "message",
  completion: "session",
})

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const directory = path.join(base, "sessions ? # é")
  const workspace = path.join(base, "workspace")
  const a = tool(path.join(base, "a"))
  const b = tool(path.join(base, "b"))
  for (const dir of [directory, workspace, a.project, b.project]) {
    yield* fs.makeDirectory(dir, { mode: 0o700 })
  }
  const key = randomKey()
  const host = {
    tools: new Map([
      ["alpha", a],
      ["beta", b],
    ]),
    workspace: yield* resolveWorkspace(workspace),
    settings: settings(key),
    directory,
  }
  return { host, key, fs, path, base, a, b }
})

const start = (host: SessionHost, alias = "alpha") =>
  Effect.gen(function* () {
    const session = yield* createSessionStore(host, alias)
    const thread = yield* Effect.gen(function* () {
      yield* (yield* ProjectBinding).bind
      const { id } = yield* (yield* ThreadStore).createThread({ agentId: "assistant" })
      yield* appendMessages(id, [user(alias)])
      return id
    }).pipe(Effect.provide(session.stores))
    const file = (yield* Path.Path).join(host.directory, `${session.id}.sqlite`)
    return { thread, file, ...session.issue() }
  }).pipe(Effect.scoped)

const refusal = (host: SessionHost, token: string) => Effect.flip(Effect.scoped(openSessionStore(host, token)))

describe("private conversation store", () => {
  it.effect("refuses publication if the registration, workspace or open store changed during a turn", () =>
    Effect.gen(function* () {
      const { host, fs, path, a, b } = yield* fixture
      const session = yield* createSessionStore(host, "alpha")
      yield* session.recheck(host)
      host.tools.set("alpha", b)
      expect((yield* Effect.flip(session.recheck(host))).reason).toBe("binding_changed")
      host.tools.set("alpha", a)
      const { root } = host.workspace
      yield* fs.rename(root, `${root}.old`)
      yield* fs.makeDirectory(root)
      expect((yield* Effect.flip(session.recheck(host))).reason).toBe("binding_changed")
      yield* fs.remove(root)
      yield* fs.rename(`${root}.old`, root)
      const file = path.join(host.directory, `${session.id}.sqlite`)
      yield* fs.rename(file, `${file}.old`)
      expect((yield* Effect.flip(session.recheck(host))).reason).toBe("store_missing")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.live("a fresh process finds just the issued conversation for two registrations of the same agent", () =>
    Effect.gen(function* () {
      const { host, key, fs, path, base } = yield* fixture
      const alpha = yield* start(host)
      const beta = yield* start(host, "beta")
      const request = path.join(base, "request.json")
      yield* fs.writeFileString(
        request,
        JSON.stringify({
          tools: [...host.tools],
          workspace: host.workspace.root,
          directory: host.directory,
          token: alpha.token,
          thread: alpha.thread,
          other: beta.thread,
        } satisfies PeerRequest),
      )
      yield* fs.chmod(host.directory, 0o300)
      const run = yield* launch(platformName, peer, [request], key).pipe(
        Effect.ensuring(fs.chmod(host.directory, 0o700).pipe(Effect.ignore)),
      )
      expect(run.code, run.err).toBe(0)
      expect(JSON.parse(run.out)).toStrictEqual({
        alias: "alpha",
        round: alpha.round,
        other: "ThreadNotFound",
        messages: ["alpha"],
      })
      const reopened = yield* openSessionStore(host, beta.token)
      expect(reopened.alias).toBe("beta")
      expect(reopened.round).toBe(beta.round)
      const next = reopened.issue()
      expect(next.round).not.toBe(beta.round)
      expect(next.token).not.toBe(beta.token)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("a continuation resolves its original root and rejects another conversation at the same inode", () =>
    Effect.gen(function* () {
      const { host, fs } = yield* fixture
      const begin = Effect.gen(function* () {
        const { file, thread, token } = yield* start(host)
        yield* raw(
          file,
          (sql) => sql`UPDATE threads SET session_id = 'session', session_due = 'b' WHERE id = ${thread}`,
        )
        const { rounds, round } = yield* openSessionStore(host, token)
        yield* rounds.start(
          thread,
          { stopTool: "ask_caller", stopToolResponseProperty: "turn" },
          { id: round, questionIds: ["target"] },
          Duration.minutes(1),
        )
        return { file, thread, token }
      }).pipe(Effect.scoped)
      const first = yield* begin
      const second = yield* begin
      const read = Effect.gen(function* () {
        const { rounds, round } = yield* openSessionStore(host, first.token)
        return yield* rounds.get(round)
      }).pipe(Effect.scoped)
      expect(yield* read).toMatchObject({ root: first.thread, state: "waiting" })
      yield* fs.writeFile(first.file, yield* fs.readFile(second.file))
      expect(yield* refusal(host, first.token)).toMatchObject({ _tag: "SessionRefused", reason: "store_replaced" })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rejects tampering and a changed key before choosing a registration", () =>
    Effect.gen(function* () {
      const { host, key } = yield* fixture
      const { token } = yield* start(host)
      const tampered = `${token.slice(0, 10)}${token[10] === "A" ? "B" : "A"}${token.slice(11)}`
      const unregistered = { ...host, tools: new Map<string, ToolRegistration>() }
      const other = randomKey()
      for (const error of [
        yield* refusal(unregistered, tampered),
        yield* refusal(unregistered, "v1.AAAA"),
        yield* refusal({ ...unregistered, settings: settings(other) }, token),
      ]) {
        expect(error).toMatchObject({ _tag: "SessionRefused", reason: "invalid_token" })
        for (const secret of [key, other, token, tampered]) {
          expect(error.message).not.toContain(secret)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("checks the registration and workspace before looking for the store", () =>
    Effect.gen(function* () {
      const { host, fs, base, a, b } = yield* fixture
      const { file, token } = yield* start(host)
      yield* fs.remove(file)
      const changed = { _tag: "SessionRefused", reason: "binding_changed" }
      for (const tool of [
        b,
        { ...a, agent: "review" },
        { ...a, configId: "acme" },
        { ...a, input: "structured" as const },
        { ...a, completion: "reply" as const },
      ]) {
        expect(yield* refusal({ ...host, tools: new Map([["alpha", tool]]) }, token)).toMatchObject(changed)
      }
      expect(yield* refusal({ ...host, tools: new Map() }, token)).toMatchObject(changed)
      expect(yield* refusal({ ...host, directory: base }, token)).toMatchObject(changed)
      expect(yield* refusal(host, token)).toMatchObject({ _tag: "SessionRefused", reason: "store_missing" })
      expect(yield* fs.exists(file)).toBe(false)
      const { root } = host.workspace
      yield* fs.rename(root, `${root}-old`)
      yield* fs.makeDirectory(root)
      expect(yield* refusal(host, token)).toMatchObject(changed)
      expect(yield* refusal({ ...host, workspace: yield* resolveWorkspace(root) }, token)).toMatchObject(changed)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("refuses a symlink or a byte-identical replacement", () =>
    Effect.gen(function* () {
      const { host, fs } = yield* fixture
      const { file, token } = yield* start(host)
      const original = `${file}.original`
      yield* fs.rename(file, original)
      const replaced = { _tag: "SessionRefused", reason: "store_replaced" }
      yield* fs.symlink(original, file)
      expect(yield* refusal(host, token)).toMatchObject(replaced)
      yield* fs.remove(file)
      yield* fs.copyFile(original, file)
      expect(yield* refusal(host, token)).toMatchObject(replaced)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("checks the project and key even when the file identity is unchanged", () =>
    Effect.gen(function* () {
      const { host, fs } = yield* fixture
      const { file, token } = yield* start(host)
      const foreign = yield* start(host, "beta")
      const rekeyed = yield* start({ ...host, settings: settings(randomKey()) })
      yield* fs.writeFile(file, yield* fs.readFile(foreign.file))
      expect((yield* refusal(host, token))._tag).toBe("ProjectMismatch")
      yield* fs.writeFile(file, yield* fs.readFile(rekeyed.file))
      expect((yield* refusal(host, token))._tag).toBe("EncryptionKeyMismatch")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("refuses a store replaced between inspection and SQLite open", () =>
    Effect.gen(function* () {
      const { host, fs } = yield* fixture
      const { file: target, token } = yield* start(host)
      const { file: source } = yield* start(host)
      let replaced = false
      const lstat = (path: string) =>
        fs.lstat(path).pipe(
          Effect.tap(() => {
            if (path !== target || replaced) {
              return Effect.void
            }
            replaced = true
            return fs.rename(source, target)
          }),
        )
      const result = yield* openSessionStore(host, token).pipe(
        Effect.provideService(FileSystem.FileSystem, { ...fs, lstat }),
        Effect.result,
      )
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "SessionRefused", reason: "store_replaced" } })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})
