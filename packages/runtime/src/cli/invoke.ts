import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { deliveryFlags, secondsFlag, sessionFlags } from "#runtime/cli/flags.ts"

const common = {
  alias: Argument.String("alias").pipe(Argument.withDescription("A registered agent tool alias")),
  timeout: secondsFlag("timeout").pipe(
    Flag.withDescription("Total seconds for input, worker startup, loading and execution. Defaults to 300."),
    Flag.withDefault(300),
  ),
  json: Flag.Boolean("json").pipe(Flag.withDescription("Print one JSON result"), Flag.withDefault(false)),
}

export const describeCommand = Command.make("describe", common, ({ alias, timeout, json }) =>
  Effect.flatMap(
    Effect.promise(() => import("#runtime/cli/invoke-handler.ts")),
    ({ runInvocation }) => runInvocation(alias, timeout, json),
  ),
).pipe(Command.withDescription("Load a registered tool and print its description and public input schema"))

export const invokeCommand = Command.make(
  "invoke",
  {
    ...common,
    message: deliveryFlags.message.pipe(Flag.atLeast(0)),
    input: Flag.String("input").pipe(
      Flag.withDescription("A JSON object, or - to read one from stdin. Use instead of --message."),
      Flag.atLeast(0),
    ),
    workspace: Flag.String("workspace").pipe(
      Flag.withDescription("Workspace directory. Defaults to the current directory."),
      Flag.withDefault("."),
    ),
    jsonl: Flag.Boolean("jsonl").pipe(
      Flag.withDescription("Print one JSON object per line: progress while the agent works, then its result"),
      Flag.withDefault(false),
    ),
    progressInterval: secondsFlag("progress-interval").pipe(
      Flag.withDescription("Shortest time in seconds between --jsonl progress lines. The newest line wins."),
      Flag.optional,
    ),
    ...sessionFlags,
  },
  ({ alias, json, timeout, ...flags }) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/invoke-handler.ts")),
      ({ runInvocation }) => runInvocation(alias, timeout, json, flags),
    ),
).pipe(
  Command.withDescription(
    "Run a registered agent tool once with either --message or --input. Answer an interactive tool's questions with the alias spindle_answer.",
  ),
)
