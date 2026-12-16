import { Console, Effect } from "effect"
import { Command } from "effect/cli"
import { describeCommand } from "#runtime/cli/invoke.ts"
import { commandErrors } from "#runtime/cli/shared.ts"
import { loadOperatorConfig } from "#runtime/operator/config.ts"

const listCommand = Command.make("list", {}, () =>
  Effect.gen(function* () {
    const { tools } = yield* loadOperatorConfig
    for (const alias of [...tools.keys()].toSorted()) {
      yield* Console.log(alias)
    }
  }).pipe(commandErrors()),
).pipe(Command.withDescription("List registered aliases without loading their agent projects"))

export const toolsCommand = Command.make("tools").pipe(
  Command.withSubcommands([listCommand, describeCommand]),
  Command.withDescription("Inspect agent tools registered in the operator configuration"),
)
