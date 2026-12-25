import { Context, Duration, Effect, Layer, Option, Path, Queue } from "effect"
import { HttpServer } from "effect/http"
import { SqlClient } from "effect/sql/SqlClient"
import { HttpServerLive, processId, Terminations } from "#platform"
import { openKeyedDatabase } from "#runtime/cli/database.ts"
import { fail, millisOf } from "#runtime/cli/flags.ts"
import { commandRegistry, definitionErrors, registryDatabase, withOutput } from "#runtime/cli/shared.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { LiveFrames } from "#runtime/execution/live.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { withRunContext } from "#runtime/execution/tree-settings.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { makeStreams } from "#runtime/server/connections.ts"
import type { Streams } from "#runtime/server/connections.ts"
import { ENDPOINT_TIMEOUT_MS } from "#runtime/server/defaults.ts"
import { projectCreateHooked } from "#runtime/server/hub.ts"
import { requestApp } from "#runtime/server/request.ts"
import type { RequestOptions } from "#runtime/server/request.ts"
import { installCapture } from "#runtime/store/capture.ts"
import { EnvRequestTtl } from "#runtime/store/env-requests.ts"
import { leftBehind, ServeAdmission, unsettledRuns } from "#runtime/store/lease.ts"
import type { Holder } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { ThreadStore } from "#runtime/store/ThreadStore.ts"

interface ServeArgs {
  readonly db: string
  readonly host: string
  readonly port: number
  readonly prefix: string
  readonly maxBody: number
  readonly maxStreams: number
  readonly endpointTimeout: number
  readonly envRequestTtl: number
  readonly hookTimeout: Option.Option<number>
  readonly loadTimeout: number
  readonly dir: string
}

// Server design note rule 2: the prefix is empty or a path, and thread routes mount below it.
const prefixOf = (prefix: string) => {
  const trimmed = prefix.replace(/\/+$/u, "")
  return trimmed === "" || /^\/[^?#]*$/u.test(trimmed) ? Effect.succeed(trimmed) : fail("--prefix must start with /")
}

// Rules 1, 22 and 25: one process, one database, one supervisor that scans the whole file, and one listener. SIGTERM
// stops accepting connections and lets in-flight requests finish within the request deadline, then applies the
// orderly exit to every live run and drops the holder row, as the scope closes in reverse.
const serving = (options: RequestOptions, listen: { readonly port: number; readonly host: string }, streams: Streams) =>
  Effect.gen(function* () {
    const supervisor = yield* ThreadSupervisor
    yield* Effect.addFinalizer(() => Effect.asVoid(supervisor.abortAll(true)))
    const timeout = Duration.millis(options.endpointTimeoutMs ?? ENDPOINT_TIMEOUT_MS)
    // Client API design note rule 31: each control poll rechecks the keys that streams and tickets hold.
    yield* Effect.forkScoped(streams.poll)
    // Rules 33 and 34: capture on the serving connection, and the hub fiber that delivers what it captures.
    yield* installCapture(yield* SqlClient)
    yield* Effect.forkScoped(streams.hub.run)
    // Rule 31: a client frame over 4 KiB closes its stream with 1009. Closing the server closes each stream with 1001.
    const websocket = { maxPayload: 4096 }
    const server = yield* Layer.build(HttpServerLive({ ...listen, gracefulShutdownTimeout: timeout, websocket }))
    yield* HttpServer.serveEffect(requestApp({ ...options, streams })).pipe(Effect.provideContext(server))
    return HttpServer.formatAddress(Context.get(server, HttpServer.HttpServer).address)
  })

export const serve = (args: ServeArgs) =>
  withOutput(({ secrets, identify }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(args.dir)
      const filename = args.db === ":memory:" ? args.db : path.resolve(args.db)
      const prefix = yield* prefixOf(args.prefix)
      const options = { prefix, maxBody: args.maxBody, endpointTimeoutMs: millisOf(args.endpointTimeout) }
      return yield* Effect.gen(function* () {
        // The server's own output redacts what the registry declares. Each run it claims redacts with its own set.
        yield* learnRegistrySecrets(newSecrets(secrets))
        yield* definitionErrors(root)
        const holder: Holder = { id: crypto.randomUUID(), pid: processId }
        let releaseLease: Effect.Effect<void> = Effect.void
        let releaseFailed = false
        // M4-26: the open refuses a database another process serves or runs work on before it writes anything, and
        // otherwise commits migration, key/project checks, holder/lease admission, and project binding in one transaction.
        const stores = yield* Layer.build(registryDatabase(filename, root, openKeyedDatabase)).pipe(
          Effect.provideService(ServeAdmission, {
            holder,
            shouldRelease: () => !releaseFailed,
            onAcquired: (release) => {
              releaseLease = release
            },
          }),
        )
        const defaults = Option.isSome(args.hookTimeout) ? { hookLimit: millisOf(args.hookTimeout.value) } : {}
        const supervisor = supervisorLayer(defaults, {
          scanScope: "database",
          persistDefaultSettings: false,
          admittedHolder: holder,
          onCloseFailure: () => {
            releaseFailed = true
          },
        })
        const unsettled: string[] = []
        // M5-2 fix round 2: run before releasing the server lease (LIFO order in the inner scope below). While the
        // live lease keeps other processes from settling runs, anything still running on holder.id did not settle.
        const checkUnsettled = unsettledRuns(Context.get(stores, SqlClient), holder.id).pipe(
          Effect.orElseSucceed(() => ["its runs could not be read"]),
          Effect.flatMap((found) => {
            unsettled.push(...found)
            return Effect.void
          }),
        )
        // Client API design note rule 36: every run this server claims writes its live frames to the hub.
        const streams = makeStreams(args.maxStreams, yield* projectCreateHooked)
        const live = streams.hub.sink(
          yield* Effect.provideContext(Effect.context<Registry | ThreadStore | SqlClient>(), stores),
        )
        const holderId = yield* Effect.scoped(
          Effect.gen(function* () {
            // Register releaseLease first and checkUnsettled second so LIFO finalizers run checkUnsettled after all
            // supervisor settlements complete and just before releaseLease drops the holder and server_lease.
            yield* Effect.addFinalizer(() => (releaseFailed ? Effect.void : releaseLease))
            yield* Effect.addFinalizer(() => checkUnsettled)
            const services = yield* Layer.build(Layer.provideMerge(supervisor, Layer.succeedContext(stores)))
            yield* RunStore.use((store) => store.recoverLost()).pipe(Effect.provideContext(services))
            const listen = { port: args.port, host: args.host }
            const address = yield* serving(options, listen, streams).pipe(Effect.provideContext(services))
            yield* identify(`listening ${address}`)
            yield* Queue.take(yield* (yield* Terminations).listen)
            return Context.get(services, ThreadSupervisor).holderId
            // A request runs creation and write hooks in its own fiber, outside the runs that the supervisor limits.
          }).pipe(Effect.provideService(LiveFrames, live), withRunContext(defaults)),
        )
        // M5-2 fix round 1, finding 2: the supervisor has closed, so a clean exit needs its writes on disk.
        const rows = yield* SqlClient.use((sql) => leftBehind(sql, holderId)).pipe(Effect.provideContext(stores))
        const left = [...unsettled, ...rows]
        if (left.length > 0) {
          return yield* fail(
            `the server stopped, but its last writes did not commit: ${left.join(", ")}. Once this process has exited, the next serve, status, or recover treats them as a crashed server's.`,
          )
        }
      }).pipe(
        Effect.provide(commandRegistry(root, args.loadTimeout)),
        Effect.scoped,
        Effect.provideService(EnvRequestTtl, millisOf(args.envRequestTtl)),
      )
    }),
  )
