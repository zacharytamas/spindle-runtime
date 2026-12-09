import { Console, Effect, Path } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { SqlClient } from "effect/sql/SqlClient"
import { commandErrors, fail, openKeyedDatabase } from "#runtime/cli/shared.ts"
import { addKey, revokeKey } from "#runtime/store/keys.ts"

// Server design note rule 10: keys come from the CLI. A key command loads no project, so it binds none (rule 23).
const keyArgs = {
  name: Argument.String("name").pipe(Argument.withDescription("The name the key is known by")),
  db: Flag.String("db").pipe(Flag.withDescription("The SQLite database file the server serves")),
}

const withKeys = <A, E>(db: string, body: (sql: SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const filename = db === ":memory:" ? db : path.resolve(db)
    return yield* Effect.flatMap(SqlClient, body).pipe(Effect.provide(openKeyedDatabase(filename)))
  }).pipe(commandErrors())

// The credential is printed once, on stdout alone, and only its digest is stored.
// Client API design note decision 2: a new key reaches only the threads it creates, and --admin reaches every thread.
const addArgs = {
  ...keyArgs,
  admin: Flag.Boolean("admin").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Reach every thread, not only the ones this key creates"),
  ),
}

const addCommand = Command.make("add", addArgs, ({ name, db, admin }) =>
  withKeys(db, (sql) =>
    Effect.flatMap(addKey(sql, name, admin ? "admin" : "owner"), (credential) =>
      credential === undefined ? fail(`a key named ${name} already exists`) : Console.log(credential),
    ),
  ),
).pipe(Command.withDescription("Create an API key, print it once, and store only its SHA-256"))

const revokeCommand = Command.make("revoke", keyArgs, ({ name, db }) =>
  withKeys(db, (sql) =>
    Effect.flatMap(revokeKey(sql, name), (revoked) =>
      revoked ? Console.error(`spindle: revoked the key ${name}`) : fail(`no active key named ${name}`),
    ),
  ),
).pipe(Command.withDescription("Revoke an API key. The server refuses it from its next request."))

export const keyCommand = Command.make("key").pipe(
  Command.withSubcommands([addCommand, revokeCommand]),
  Command.withDescription("Manage the API keys that spindle serve accepts"),
)
