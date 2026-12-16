import { Effect } from "effect"
import { Command } from "effect/cli"
import { describeCommand } from "#runtime/cli/invoke.ts"

const listCommand = Command.make("list", {}, () =>
  Effect.flatMap(
    Effect.promise(() => import("#runtime/cli/tools-handler.ts")),
    ({ listTools }) => listTools,
  ),
).pipe(Command.withDescription("List registered aliases without loading their agent projects"))

export const toolsCommand = Command.make("tools").pipe(
  Command.withSubcommands([listCommand, describeCommand]),
  Command.withDescription("Inspect agent tools registered in the operator configuration"),
)
