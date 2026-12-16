import { Console, Effect } from "effect"
import { commandErrors } from "#runtime/cli/flags.ts"
import { loadOperatorConfig } from "#runtime/operator/config.ts"

export const listTools = Effect.gen(function* () {
  const { tools } = yield* loadOperatorConfig
  for (const alias of [...tools.keys()].toSorted()) {
    yield* Console.log(alias)
  }
}).pipe(commandErrors())
