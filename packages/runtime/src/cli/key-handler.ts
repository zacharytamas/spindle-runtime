import { Console, Effect, Path } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { openKeyedDatabase } from "#runtime/cli/database.ts"
import { commandErrors, fail } from "#runtime/cli/flags.ts"
import { addKey, revokeKey } from "#runtime/store/keys.ts"

const withKeys = <A, E>(db: string, body: (sql: SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const filename = db === ":memory:" ? db : path.resolve(db)
    return yield* Effect.flatMap(SqlClient, body).pipe(Effect.provide(openKeyedDatabase(filename)))
  }).pipe(commandErrors())

export const addKeyCommand = ({
  name,
  db,
  admin,
}: {
  readonly name: string
  readonly db: string
  readonly admin: boolean
}) =>
  withKeys(db, (sql) =>
    Effect.flatMap(addKey(sql, name, admin ? "admin" : "owner"), (credential) =>
      credential === undefined ? fail(`a key named ${name} already exists`) : Console.log(credential),
    ),
  )

export const revokeKeyCommand = ({ name, db }: { readonly name: string; readonly db: string }) =>
  withKeys(db, (sql) =>
    Effect.flatMap(revokeKey(sql, name), (revoked) =>
      revoked ? Console.error(`spindle: revoked the key ${name}`) : fail(`no active key named ${name}`),
    ),
  )
