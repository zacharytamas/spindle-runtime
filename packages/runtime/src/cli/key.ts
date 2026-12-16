import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"

// Server design note rule 10: keys come from the CLI. A key command loads no project, so it binds none (rule 23).
const keyArgs = {
  name: Argument.String("name").pipe(Argument.withDescription("The name the key is known by")),
  db: Flag.String("db").pipe(Flag.withDescription("The SQLite database file the server serves")),
}

// The credential is printed once, on stdout alone, and only its digest is stored.
// Client API design note decision 2: a new key reaches only the threads it creates, and --admin reaches every thread.
const addArgs = {
  ...keyArgs,
  admin: Flag.Boolean("admin").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Reach every thread, not only the ones this key creates"),
  ),
}

const addCommand = Command.make("add", addArgs, (args) =>
  Effect.flatMap(
    Effect.promise(() => import("#runtime/cli/key-handler.ts")),
    ({ addKeyCommand }) => addKeyCommand(args),
  ),
).pipe(Command.withDescription("Create an API key, print it once, and store only its SHA-256"))

const revokeCommand = Command.make("revoke", keyArgs, (args) =>
  Effect.flatMap(
    Effect.promise(() => import("#runtime/cli/key-handler.ts")),
    ({ revokeKeyCommand }) => revokeKeyCommand(args),
  ),
).pipe(Command.withDescription("Revoke an API key. The server refuses it from its next request."))

export const keyCommand = Command.make("key").pipe(
  Command.withSubcommands([addCommand, revokeCommand]),
  Command.withDescription("Manage the API keys that spindle serve accepts"),
)
