import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"

export const addCommand = Command.make(
  "add",
  {
    spec: Argument.String("package").pipe(
      Argument.withDescription("npm package that declares Spindle tools, such as standardagent-code-reviewer"),
    ),
    alias: Flag.String("alias").pipe(
      Flag.withDescription("Register the package's tool under this name instead of its own"),
      Flag.optional,
    ),
    connection: Flag.String("connection").pipe(
      Flag.withDescription("Provider connection for the agent's model. Creates it if the name is new."),
      Flag.optional,
    ),
    baseUrl: Flag.String("base-url").pipe(Flag.withDescription("Endpoint of a new connection"), Flag.optional),
    apiKeyEnv: Flag.String("api-key-env").pipe(
      Flag.withDescription(
        "Name of the environment variable that holds the new connection's key, never the key itself",
      ),
      Flag.optional,
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Show what would change. The package is inspected in a temporary directory."),
      Flag.withDefault(false),
    ),
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/add-handler.ts")),
      ({ addPackage }) => addPackage(args),
    ),
).pipe(Command.withDescription("Install an agent package from npm and register its tools"))
