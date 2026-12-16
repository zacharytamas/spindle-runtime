import { Console, Effect, Option, Path } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { openDatabase, openKeyedDatabase } from "#runtime/cli/database.ts"
import { commandErrors, fail } from "#runtime/cli/flags.ts"
import { refusingLease } from "#runtime/store/lease.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

const time = (micros: number) =>
  micros === 0 ? "0" : `${new Date(Math.floor(micros / 1000)).toISOString()} (${micros})`

// Execution State section 4: the run status, read the way any process reads it. A thread whose process is gone is settled as lost first. The command prints codes, times, and counts, and no text that a thread holds.
export const status = (args: { readonly thread: string; readonly db: string }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    // Audit finding 14: :memory: names SQLite's in-memory database, not a file in the working directory.
    const filename = args.db === ":memory:" ? args.db : path.resolve(args.db)
    const database = openDatabase(filename)
    yield* Effect.gen(function* () {
      const runStore = yield* RunStore
      const threadStore = yield* ThreadStore
      // Client API design note rule 2: the repair checks the lease in its own transaction, which it opens only for a run
      // whose process looks gone. While a server holds the database, its stored status is the thread's status.
      yield* runStore.recoverLost(args.thread)
      const thread = yield* threadStore
        .getThread(args.thread)
        .pipe(Effect.catchTag("ThreadNotFound", () => fail(`no thread ${args.thread} in ${filename}`)))
      const { state, since, reason } = thread.status
      yield* Console.log(`${state} ${reason ?? "none"} since ${time(since)}`)
      const holder = yield* runStore.holderOf(thread.id)
      if (holder !== null) {
        yield* Console.log(`held by process ${holder.pid}`)
      }
      yield* Console.log(`queued ${yield* runStore.queueLength(thread.id)}`)
      for (const failed of yield* runStore.failedDeliveries(thread.id)) {
        yield* Console.log(`failed delivery ${failed.seq} ${failed.kind} queued ${time(failed.queued_at)}`)
      }
      if (thread.terminated !== null) {
        yield* Console.log(`terminated ${time(thread.terminated)}`)
      }
    }).pipe(Effect.provide(database))
  }).pipe(commandErrors())

export const recover = ({
  thread,
  db,
  force,
  discardFailed,
}: {
  readonly thread: string
  readonly db: string
  readonly discardFailed: Option.Option<string>
  readonly force: boolean
}) =>
  Effect.gen(function* () {
    const store = yield* RunStore
    // Client API design note rule 2 and decision 6: every path refuses while a server holds the database.
    const sql = yield* SqlClient
    const refusing = <A, E, R>(write: Effect.Effect<A, E, R>) => refusingLease(sql, write)
    if (Option.isSome(discardFailed)) {
      if (!/^-?[0-9]+$/u.test(discardFailed.value)) {
        return yield* fail("--discard-failed takes an integer sequence number")
      }
      const seq = BigInt(discardFailed.value).toString()
      const kind = yield* refusing(store.discardFailed(thread, seq)).pipe(
        Effect.catchTag("ThreadTerminated", () => fail(`thread ${thread} is terminated, so its queue is kept`)),
      )
      if (kind === undefined) {
        return yield* fail(`thread ${thread} has no failed delivery ${seq}`)
      }
      return yield* Console.log(`thread ${thread}: removed failed delivery ${seq} (${kind}). Nothing else changed.`)
    }
    const result = yield* refusing(store.recoverThread(thread, force))
    if (result.kind === "atRest") {
      return yield* Console.log(
        `thread ${thread} is not running (${result.thread.status.state} ${result.thread.status.reason ?? "none"}). Nothing changed.`,
      )
    }
    if (result.kind === "alive") {
      return yield* Console.log(
        `thread ${thread} is running in process ${result.pid}, which is alive. Nothing changed. Run again with --force to settle the thread as failed (execution_lost).`,
      )
    }
    if (result.kind === "missingHolder") {
      return yield* Console.log(`thread ${thread} had no recorded holder. Settled it as failed (execution_lost).`)
    }
    const line = force
      ? `thread ${thread} was running in process ${result.pid}. Settled it as failed (execution_lost). That process can write nothing more to the thread.`
      : `thread ${thread} was running in process ${result.pid}, which is gone. Settled it as failed (execution_lost).`
    yield* Console.log(line)
  }).pipe(
    Effect.provide(openKeyedDatabase(db)),
    Effect.catchTag("ThreadNotFound", () => fail(`no thread ${thread} in ${db}`)),
    commandErrors(),
  )
