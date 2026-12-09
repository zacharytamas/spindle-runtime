import { Context, Data, Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { processAlive, processId } from "#platform"
import { nowMicros } from "#runtime/store/database.ts"
import type { Holder } from "#runtime/store/model.ts"

// Client API design note rules 1 to 3: the serving process's lease on its database. Every function here runs inside its
// caller's write transaction, so its check and the write that follows commit together.

// Rule 1: set by serve while it builds its supervisor, so that supervisor's holder takes the lease.
export const Serving = Context.Reference<boolean>("spindle/Serving", { defaultValue: () => false })

const startedText = (micros: number) => new Date(Math.floor(micros / 1000)).toISOString()

// Rule 2: a refused command names the server's pid and start time.
export class ServerLeased extends Data.TaggedError("ServerLeased")<{
  readonly pid: number
  readonly startedAt: number
}> {
  override get message() {
    return `spindle serve in process ${this.pid}, started ${startedText(this.startedAt)}, holds this database. Use its HTTP routes, or stop that server first.`
  }
}

// Rule 1: a server refuses a database on which another live process runs work.
export class DatabaseHeld extends Data.TaggedError("DatabaseHeld")<{ readonly pid: number }> {
  override get message() {
    return `process ${this.pid} runs work on this database, so it cannot be served. Let that command finish, or stop it first.`
  }
}

// Rule 3 and decision 6: only processAlive frees a lease, and time never decides. A pid that is not positive, or this
// process's own, is not another live process: a row with this pid that this process did not write outlived its writer.
const otherLive = (pid: number) => (pid > 0 && pid !== processId ? processAlive(pid) : Effect.succeed(false))

export const liveLease = (sql: SqlClient) =>
  Effect.gen(function* () {
    const [lease] = yield* sql<{ pid: number; started_at: number }>`SELECT pid, started_at FROM server_lease`
    return lease !== undefined && (yield* otherLive(lease.pid)) ? lease : undefined
  })

// Rules 1 and 2: a command that runs work or writes recovery state refuses while another process holds a live lease.
export const refuseLease = (sql: SqlClient) =>
  Effect.flatMap(liveLease(sql), (lease) =>
    lease ? Effect.fail(new ServerLeased({ pid: lease.pid, startedAt: lease.started_at })) : Effect.void,
  )

// Rule 2: a command that writes without becoming a holder checks the lease in its own write transaction. recover
// refuses, and status reports without repairing.
export const refusingLease = <A, E, R>(sql: SqlClient, write: Effect.Effect<A, E, R>) =>
  sql.withTransaction(Effect.andThen(refuseLease(sql), write))
export const unlessLeased = <A, E, R>(sql: SqlClient, write: Effect.Effect<A, E, R>) =>
  sql.withTransaction(Effect.flatMap(liveLease(sql), (lease) => (lease ? Effect.void : Effect.asVoid(write))))

// Rule 1: serve finds no live lease and no live holder of another process before it writes its holder.
export const refuseServe = (sql: SqlClient) =>
  Effect.gen(function* () {
    yield* refuseLease(sql)
    for (const { pid } of yield* sql<{ pid: number }>`SELECT DISTINCT pid FROM holders`)
      if (yield* otherLive(pid)) return yield* new DatabaseHeld({ pid })
  })

// Rule 3: serve's lease replaces a dead one in the transaction that checked it. It references its holder row, so the
// transaction that deletes that row deletes the lease too.
export const writeLease = (sql: SqlClient, holder: Holder) =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM server_lease`
    const lease = { slot: 1, holder_id: holder.id, pid: holder.pid, started_at: yield* nowMicros }
    yield* sql`INSERT INTO server_lease ${sql.insert(lease)}`
  })
