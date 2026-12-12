import { Console, Effect, Option, Path } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { commandErrors, fail, note } from "#runtime/cli/shared.ts"
import { generateTypes } from "#runtime/registry/typegen.ts"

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
  ({ dir, out, check }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(dir)
      const target = Option.match(out, { onNone: () => ({}), onSome: (file) => ({ out: path.resolve(file) }) })
      const result = yield* generateTypes({ root, check, ...target }).pipe(
        Effect.catchTag("TypeRegistryError", (error) => fail(error.message)),
      )
      for (const warning of result.warnings) {
        yield* note(`warning: ${warning}`)
      }
      const state = result.changed ? "wrote" : "unchanged"
      yield* Console.log(check ? `${result.file} is current` : `${state} ${result.file}`)
    }).pipe(commandErrors()),
).pipe(Command.withDescription("Generate the StandardAgentSpec type registry declaration for a project"))
