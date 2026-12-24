import { ConfigProvider, Duration, Effect, FileSystem, Layer, Logger, ManagedRuntime, Path } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import type {
  DriverRunOutcome,
  LoadOptions,
  Project,
  RuntimeDriver,
  RuntimeSession,
  StoredThread,
} from "#conformance/RuntimeDriver.ts"
import { project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { PlatformLive, SqliteLive } from "#platform"
import { configured } from "#runtime/execution/definition-facts.ts"
import { HookTimeout } from "#runtime/execution/hooks.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { routeKey } from "#runtime/providers/connection.ts"
import type { Route } from "#runtime/providers/routes.ts"
import type { Definition, Kind, Package } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { definitionIndex } from "#runtime/registry/resolve.ts"
import { validate } from "#runtime/registry/validate.ts"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { inMemory, storeAt } from "#runtime/test/store/contract-fixtures.ts"

const definition = (kind: Kind, name: string, value: unknown, pkg?: Package): Definition => ({
  kind,
  name,
  qualifiedName: pkg ? `${pkg.signature.packageId}/${name}` : name,
  package: pkg,
  file: pkg ? pkg.file : `memory/${kind}s/${name}`,
  path: pkg ? `${kind}s.${name}` : "",
  value,
})

export interface PackedInput {
  readonly packageId: string
  readonly entryAgents?: readonly string[]
  readonly agents?: Project["agents"]
  readonly prompts?: Project["prompts"]
  readonly models?: Project["models"]
  readonly tools?: Project["tools"]
  readonly hooks?: Project["hooks"]
  readonly effects?: Readonly<Record<string, unknown>>
  readonly handlers?: Readonly<Record<string, unknown>>
}

const collectDefinitions = (
  input: Pick<PackedInput, "agents" | "prompts" | "models" | "tools" | "hooks" | "handlers" | "effects">,
  pkg?: Package,
): Definition[] => [
  ...(input.agents ?? []).map((agent) => definition("agent", agent.name, agent, pkg)),
  ...(input.prompts ?? []).map((prompt) => definition("prompt", prompt.name, prompt, pkg)),
  ...(input.models ?? []).map((model) => definition("model", model.name, model, pkg)),
  ...Object.entries(input.tools ?? {}).map(([name, tool]) => definition("tool", name, tool, pkg)),
  ...(input.hooks ?? []).map((hook) => definition("hook", hook.id, hook, pkg)),
  ...Object.entries(input.effects ?? {}).map(([name, effect]) => definition("effect", name, effect, pkg)),
  ...Object.entries(input.handlers ?? {}).map(([name, handler]) => definition("handler", name, handler, pkg)),
]

// The scenarios define a project in memory, so this registry holds the values without a directory.
export const registryOf = (project: Project, routes?: readonly Route[]) => {
  const extended = project as Project & {
    readonly effects?: Readonly<Record<string, unknown>>
    readonly handlers?: Readonly<Record<string, unknown>>
    readonly packages?: readonly PackedInput[]
  }
  const packages: Package[] = []
  const definitions = collectDefinitions(extended)
  for (const pack of extended.packages ?? []) {
    const pkg: Package = {
      signature: { packageId: pack.packageId, version: "1.0.0", source: "local", packedAt: 0 },
      entryAgents: pack.entryAgents ?? [],
      file: `memory/packed/${pack.packageId}/index.js`,
      manifestFile: `memory/packed/${pack.packageId}/package.json`,
      manifest: {},
      meta: {},
    }
    packages.push(pkg)
    definitions.push(...collectDefinitions(pack, pkg))
  }
  return registryLayer(definitions, packages, "memory", routes)
}

// Design note rules 27 and 28: an in-memory registry reads its configuration and facts as Registry.layer does.
export const registryLayer = (
  definitions: readonly Definition[],
  packages: readonly Package[] = [],
  root = "memory",
  routes: readonly Route[] = [],
) =>
  Layer.effect(
    Registry,
    configured(
      {
        root,
        definitions,
        packages,
        endpoints: [],
        issues: [],
        ...definitionIndex(definitions, packages, []),
      },
      new Map(routes.map((route) => [routeKey(route.provider, route.model), route])),
    ),
  )

export type ExtendedSetup = Setup & {
  readonly effects?: Readonly<Record<string, unknown>>
  readonly handlers?: Readonly<Record<string, unknown>>
  readonly packages?: readonly PackedInput[]
}

const buildProject = (setup: ExtendedSetup): Project => {
  const { effects, handlers, packages, ...rest } = setup
  const proj = project(rest)
  return {
    ...proj,
    ...(effects ? { effects } : {}),
    ...(handlers ? { handlers } : {}),
    ...(packages ? { packages } : {}),
  } as Project
}

export const makeLayer = (
  setup: ExtendedSetup,
  options: {
    readonly instanceEnv?: Readonly<Record<string, string>>
    readonly routes?: readonly Route[]
    readonly configProvider?: ConfigProvider.ConfigProvider
    readonly logs?: string[]
    readonly stores?: typeof inMemory
    readonly filename?: string
    readonly toolTimeout?: (name: string) => Duration.Duration | undefined
    // Server rule 23: the supervisor's own settings, such as the process's printing set.
    readonly defaults?: ExecutionOptions
    readonly supervisor?: Parameters<typeof supervisorLayer>[1]
    // Quality review, finding 6: false builds the supervisor with no registry, which each call then supplies.
    readonly ambientRegistry?: false
  } = {},
) => {
  const db = options.filename === undefined ? (options.stores ?? inMemory) : storeAt(options.filename)
  const registry = registryOf(buildProject(setup), options.routes)
  const supervisor = Layer.provideMerge(
    supervisorLayer(
      { ...options.defaults, ...(options.toolTimeout && { toolTimeout: options.toolTimeout }) },
      options.supervisor,
    ),
    db,
  )
  return Layer.mergeAll(
    registry,
    options.ambientRegistry === false ? supervisor : supervisor.pipe(Layer.provide(registry)),
    options.logs
      ? Logger.layer([Logger.make((entry) => options.logs?.push(Logger.formatSimple.log(entry)))])
      : Layer.empty,
  ).pipe(
    Layer.provideMerge(
      ConfigProvider.layer(options.configProvider ?? ConfigProvider.fromEnvRecord(options.instanceEnv ?? {})),
    ),
  )
}

type Row = Record<string, unknown>

const text = (value: unknown) => (typeof value === "string" ? value : null)
const count = (value: unknown) => (typeof value === "number" ? value : null)

// The rows are read with SELECT *, so that a column this version of the store does not have reads as absent.
const inspectThread = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const [thread] = yield* sql.unsafe<Row>("SELECT * FROM threads WHERE id = ?", [threadId])
    if (thread === undefined) {
      return yield* Effect.die(new Error(`no thread ${threadId}`))
    }
    const holders = yield* sql.unsafe<Row>("SELECT * FROM holders WHERE id = ?", [thread.holder_id ?? ""])
    const messages = yield* sql.unsafe<Row>("SELECT * FROM messages WHERE thread_id = ? ORDER BY seq", [threadId])
    const queue = yield* sql.unsafe<Row>("SELECT * FROM queue WHERE thread_id = ? ORDER BY seq", [threadId])
    const values = yield* sql.unsafe<Row>("SELECT * FROM kv WHERE thread_id = ? ORDER BY key", [threadId])
    const flowId = text(thread.flow_id)
    return {
      status: {
        state: thread.run_state as StoredThread["status"]["state"],
        since: Number(thread.run_since),
        reason: text(thread.run_reason),
      },
      terminated: count(thread.terminated_at),
      claim: flowId === null ? null : { flowId, pid: count(holders[0]?.pid) },
      revision: Number(thread.revision),
      messages: messages.map((row) => ({
        id: String(row.id),
        seq: Number(row.seq),
        role: String(row.role),
        content: text(row.content),
        flowId: text(row.flow_id),
        callerSeq: count(row.caller_seq),
      })),
      queue: queue.map((row) => ({
        seq: Number(row.seq),
        kind: String(row.kind),
        payload: String(row.payload),
        failed: row.disposition === "failed_delivery",
      })),
      values: Object.fromEntries(values.map((row) => [String(row.key), JSON.parse(String(row.value))])),
    } satisfies StoredThread
  })

const makeRowsRuntime = (filename: string) => ManagedRuntime.make(Layer.fresh(SqliteLive({ filename })))
const makeStoreRuntime = (filename: string) => ManagedRuntime.make(storeAt(filename))

// Each session owns a connection and a distinct holder in this test process.
const openSession = (
  registry: ReturnType<typeof registryOf>,
  filename: string,
  options: LoadOptions,
  cleanup: () => Promise<void>,
): RuntimeSession => {
  const logs: string[] = []
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      registry,
      Layer.provideMerge(supervisorLayer(), storeAt(filename)).pipe(Layer.provide(registry)),
      Logger.layer([Logger.make((entry) => logs.push(Logger.formatSimple.log(entry)))]),
      options.hookTimeoutMs === undefined
        ? Layer.empty
        : Layer.succeed(HookTimeout, Duration.millis(options.hookTimeoutMs)),
    ).pipe(Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.instanceEnv ?? {})))),
  )
  // A store on its own connection, opened on first use, that reads and writes as another process would.
  let other: ReturnType<typeof makeStoreRuntime> | undefined
  const elsewhere = () => {
    other ??= makeStoreRuntime(filename)
    return other
  }
  // A connection without the store, allocated lazily for raw row reads and fault triggers.
  let rows: ReturnType<typeof makeRowsRuntime> | undefined
  const withSql = <A, E>(use: (sql: SqlClient) => Effect.Effect<A, E>) => {
    if (rows === undefined) {
      rows = makeRowsRuntime(filename)
    }
    return rows.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* SqlClient)
      }),
    )
  }
  return {
    createThread: (agent) => runtime.runPromise(Effect.map(createThread(agent), (thread) => thread.id)),
    state: (threadId) => runtime.runPromise(stateAtRest(threadId)),
    logs: () => [...logs],
    send: (threadId, content, { onHold, ...options } = {}) =>
      runtime
        .runPromise(
          sendMessage(threadId, content, {
            ...options,
            ...(onHold && { onHold: (operation) => Effect.sync(() => onHold(operation)) }),
          }),
        )
        .then(
          (delivery): DriverRunOutcome =>
            delivery.outcome ?? {
              status: delivery.status.state === "failed" ? "failed" : "idle",
              reason: delivery.status.reason ?? "",
              steps: 0,
              modelCalls: [],
            },
        ),
    settled: (threadId) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const supervisor = yield* ThreadSupervisor
          return yield* supervisor.settled(threadId)
        }),
      ),
    peer: async () => openSession(registry, filename, options, () => Promise.resolve()),
    messages: (threadId) =>
      elsewhere()
        .runPromise(MessageStore.use((s) => s.getMessages(threadId, { order: "asc", includeSilent: true })))
        .then((result) => result.messages),
    seed: (threadId, messages) =>
      elsewhere()
        .runPromise(appendMessages(threadId, messages))
        .then(() => undefined),
    abort: (threadId) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const supervisor = yield* ThreadSupervisor
          return (yield* supervisor.abort(threadId)) !== undefined
        }),
      ),
    inspect: (threadId) => withSql((sql) => inspectThread(threadId).pipe(Effect.provideService(SqlClient, sql))),
    forceRecover: (threadId) =>
      elsewhere()
        .runPromise(RunStore.use((s) => s.recoverThread(threadId, true)))
        .then(() => undefined),
    queueRaw: (threadId, kind, payload) =>
      withSql((sql) =>
        sql.unsafe("INSERT INTO queue (thread_id, kind, payload, queued_at) VALUES (?, ?, ?, 0)", [
          threadId,
          kind,
          payload,
        ]),
      ).then(() => undefined),
    // A trigger cannot take a bound value, and a thread id is a UUID that the runtime made.
    breakSettlement: (threadId) =>
      /^[0-9a-f-]{36}$/u.test(threadId)
        ? withSql((sql) =>
            sql.unsafe(
              `CREATE TRIGGER driver_break_settlement BEFORE UPDATE ON threads
               WHEN OLD.id = '${threadId}' AND OLD.run_state = 'running' AND NEW.run_state <> 'running'
               BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`,
            ),
          ).then(() => undefined)
        : Promise.reject(new Error(`${threadId} is not a thread id`)),
    close: async () => {
      await runtime.dispose()
      await other?.dispose()
      if (rows !== undefined) {
        await rows.dispose()
      }
      await cleanup()
    },
  }
}

export const spindleDriver: RuntimeDriver = {
  name: "spindle",
  load: async (project, options = {}) => {
    const registry = registryOf(project)
    const { issues } = await Effect.runPromise(validate.pipe(Effect.provide(registry)))
    const errors = issues.filter((issue) => issue.severity === "error")
    if (errors.length > 0) {
      throw new Error(errors.map((issue) => `${issue.code} ${issue.file}:${issue.path} ${issue.message}`).join("\n"))
    }
    const { dir, filename } = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectory({ prefix: "spindle-driver-" })
        return { dir, filename: path.join(dir, "spindle.db") }
      }).pipe(Effect.provide(PlatformLive)),
    )
    return openSession(registry, filename, options, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.remove(dir, { recursive: true })
        }).pipe(Effect.provide(PlatformLive)),
      ),
    )
  },
}
