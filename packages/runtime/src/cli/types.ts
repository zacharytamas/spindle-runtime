import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"

// M7 design note rules 24 to 26: spindle types writes or checks the project's type registry declaration.
export const typesCommand = Command.make(
  "types",
  {
    dir: Argument.String("dir").pipe(
      Argument.withDescription("The project directory that holds agents/"),
      Argument.withDefault("."),
    ),
    out: Flag.String("out").pipe(
      Flag.withDescription(
        "The declaration file to write, relative to the working directory. The default is .agents/types.d.ts in the project.",
      ),
      Flag.optional,
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDescription(
        "Check without writing. Require current output selected by tsconfig root-file rules. Imports and triple-slash references alone do not count.",
      ),
      Flag.withDefault(false),
    ),
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/types-handler.ts")),
      ({ generateTypesCommand }) => generateTypesCommand(args),
    ),
).pipe(Command.withDescription("Generate the StandardAgentSpec type registry declaration for a project"))
