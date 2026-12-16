import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { deliveryFlags } from "#runtime/cli/flags.ts"

export const runCommand = Command.make(
  "run",
  {
    agent: Argument.String("agent").pipe(Argument.withDescription("The agent that receives the message")),
    ...deliveryFlags,
    db: Flag.String("db").pipe(
      Flag.withDescription("The SQLite database file. Without it the thread lives in memory and ends with the run."),
      Flag.withDefault(":memory:"),
    ),
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/run-handler.ts")),
      ({ deliver }) => deliver(args, { agent: args.agent }),
    ),
).pipe(Command.withDescription("Send one message to an agent and print its replies"))
