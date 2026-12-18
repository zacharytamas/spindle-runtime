import { Context, Data, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { Hex } from "effect/encoding"
import { effectiveUserId, sha256Hex, SqliteLive } from "#platform"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import type { WorkspaceBinding } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { InvocationRounds } from "#runtime/store/invocation-rounds.ts"
import { fileKey, openContinuation, sealContinuation } from "#runtime/store/sealed.ts"
import type { KeySettings } from "#runtime/store/sealed.ts"
import { sealedLayer } from "#runtime/store/sqlite.ts"

export interface SessionHost {
  readonly tools: ReadonlyMap<string, ToolRegistration>
  readonly workspace: WorkspaceBinding
  // Bun cannot resolve a directory it may search but not list.
  readonly directory: string
  readonly settings: KeySettings
}

const hex128 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u))
const StoreId = hex128.pipe(Schema.brand("StoreId"))
const RoundId = hex128.pipe(Schema.brand("RoundId"))
const random128 = () => Hex.encode(crypto.getRandomValues(new Uint8Array(16)))

const decimal = Schema.String.check(Schema.isPattern(/^\d+$/u))
const Locator = Schema.Struct({
  alias: Schema.String,
  store: StoreId,
  round: RoundId,
  fileIdentity: Schema.Tuple([decimal, decimal]),
  bindingDigest: Schema.String,
})
const decodeLocator = Schema.decodeUnknownOption(Schema.fromJsonString(Locator), { onExcessProperty: "error" })

const REFUSALS = {
  invalid_token: "The continuation is not one this server issued.",
  binding_changed: "The registration, project, workspace or session directory changed since the conversation started.",
  store_missing: "The conversation's store no longer exists.",
  store_replaced: "The conversation's store was replaced.",
} as const

class SessionRefused extends Data.TaggedError("SessionRefused")<{ readonly reason: keyof typeof REFUSALS }> {
  override get message() {
    return REFUSALS[this.reason]
  }
}

const refused = (reason: keyof typeof REFUSALS) => new SessionRefused({ reason })

export const checkSessionDirectory = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs
    .lstat(directory)
    .pipe(Effect.mapError(() => "--sessions-dir must name an existing private directory."))
  const owned = Option.isSome(info.uid) && info.uid.value === effectiveUserId
  const permissions = info.mode % 0o1000
  if (info.type !== "Directory" || !owned || (permissions !== 0o700 && permissions !== 0o300)) {
    return yield* Effect.fail(
      "--sessions-dir must be a private directory owned by this user. Use mode 0700 and avoid symbolic links.",
    )
  }
  yield* fs.access(directory, { writable: true }).pipe(Effect.mapError(() => "--sessions-dir must be writable."))
})

const bindingOf = (host: SessionHost, alias: string) =>
  Effect.gen(function* () {
    const tool = host.tools.get(alias)
    if (tool === undefined) {
      return yield* refused("binding_changed")
    }
    const { root, dev, ino } = host.workspace
    const current = yield* resolveWorkspace(root)
    if (current.root !== root || current.dev !== dev || current.ino !== ino) {
      return yield* refused("binding_changed")
    }
    yield* checkSessionDirectory(host.directory)
    const project = yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(tool.project))
    const { agent, input, completion, configId = null } = tool
    const fields = [alias, project, agent, input, completion, configId, root, dev, ino, host.directory]
    return { project, tool, agent, digest: sha256Hex(JSON.stringify(fields)) }
  }).pipe(Effect.mapError(() => refused("binding_changed")))

type Route = Omit<typeof Locator.Type, "round">

const checkedBinding = Effect.fnUntraced(function* (host: SessionHost, route: Route) {
  const binding = yield* bindingOf(host, route.alias)
  if (binding.digest !== route.bindingDigest) {
    return yield* refused("binding_changed")
  }
  return binding
})

const identityOf = (info: FileSystem.File.Info) =>
  info.type === "File" && Option.isSome(info.ino)
    ? ([info.dev.toString(), info.ino.value.toString()] as const)
    : undefined

const checkFile = Effect.fnUntraced(function* (file: string, expected: typeof Locator.Type.fileIdentity) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs
    .lstat(file)
    .pipe(
      Effect.catchTag("PlatformError", (error) =>
        Effect.fail(error.reason._tag === "NotFound" ? refused("store_missing") : error),
      ),
    )
  const actual = identityOf(info)
  if (actual?.[0] !== expected[0] || actual[1] !== expected[1]) {
    return yield* refused("store_replaced")
  }
})

const connect = Effect.fnUntraced(function* (
  file: string,
  expected: typeof Locator.Type.fileIdentity,
  key: Uint8Array,
  project: string,
) {
  yield* checkFile(file, expected)
  const url = yield* (yield* Path.Path).toFileUrl(file)
  // SQLite mode=rw never creates a file removed after inspection.
  const sqlite = SqliteLive({ filename: `${url.href}?mode=rw`, disableWAL: true }).pipe(
    Layer.tap(() => checkFile(file, expected)),
  )
  return yield* Layer.build(Layer.provide(sealedLayer(key, project), sqlite))
})

const sessionOf = (
  key: Uint8Array,
  locator: Route,
  agent: string,
  stores: Effect.Success<ReturnType<typeof connect>>,
) => ({
  alias: locator.alias,
  id: locator.store,
  stores,
  rounds: Context.get(stores, InvocationRounds)({ store: locator.store, digest: locator.bindingDigest, agent }),
  recheck: Effect.fnUntraced(function* (host: SessionHost) {
    const { tool } = yield* checkedBinding(host, locator)
    const file = (yield* Path.Path).join(host.directory, `${locator.store}.sqlite`)
    yield* checkFile(file, locator.fileIdentity)
    return tool
  }),
  issue: () => {
    const round = RoundId.make(random128())
    return { round, token: sealContinuation(key, JSON.stringify({ ...locator, round } satisfies typeof Locator.Type)) }
  },
})

export const createSessionStore = Effect.fnUntraced(function* (
  host: SessionHost,
  alias: string,
  selected?: ToolRegistration,
) {
  const key = yield* fileKey(host.settings)
  const { project, tool, agent, digest } = yield* bindingOf(host, alias)
  if (selected && selected !== tool) {
    return yield* refused("binding_changed")
  }
  const fs = yield* FileSystem.FileSystem
  const store = StoreId.make(random128())
  const file = (yield* Path.Path).join(host.directory, `${store}.sqlite`)
  const identity = yield* Effect.scoped(
    fs.open(file, { flag: "wx", mode: 0o600 }).pipe(
      Effect.flatMap((handle) => handle.stat),
      Effect.map(identityOf),
    ),
  )
  if (identity === undefined) {
    return yield* refused("store_replaced")
  }
  const stores = yield* connect(file, identity, key, project)
  return sessionOf(key, { alias, store, fileIdentity: identity, bindingDigest: digest }, agent, stores)
})

export const openSessionStore = Effect.fnUntraced(function* (host: SessionHost, token: string) {
  const key = yield* fileKey(host.settings)
  const locator = Option.flatMap(openContinuation(key, token), decodeLocator)
  if (Option.isNone(locator)) {
    return yield* refused("invalid_token")
  }
  const { round, ...route } = locator.value
  const { store, fileIdentity } = route
  const { project, agent, tool } = yield* checkedBinding(host, route)
  const file = (yield* Path.Path).join(host.directory, `${store}.sqlite`)
  const stores = yield* connect(file, fileIdentity, key, project)
  const session = sessionOf(key, route, agent, stores)
  if (!(yield* session.rounds.matchesStore)) {
    return yield* refused("store_replaced")
  }
  return { ...session, round, tool }
})
