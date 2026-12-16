import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { loadTimeoutFlag } from "#runtime/cli/flags.ts"

export const validateCommand = Command.make(
  "validate",
  {
    loadTimeout: loadTimeoutFlag,
    dir: Argument.String("dir").pipe(
      Argument.withDescription(
        "The project directory that holds agents/, or with --package a package directory or .tgz",
      ),
      Argument.withDefault("."),
    ),
    json: Flag.Boolean("json").pipe(Flag.withDescription("Print issues as JSON"), Flag.withDefault(false)),
    list: Flag.Boolean("list").pipe(
      Flag.withDescription("Print the resolved definitions without running them"),
      Flag.withDefault(false),
    ),
    routes: Flag.Boolean("routes").pipe(
      Flag.withDescription("Print how the active model definitions resolve without contacting providers"),
      Flag.withDefault(false),
    ),
    package: Flag.Boolean("package").pipe(
      Flag.withDescription(
        "Pack the directory, or take the .tgz, install it in a clean project, and validate it there",
      ),
      Flag.withDefault(false),
    ),
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/validate-handler.ts")),
      ({ validateProject }) => validateProject(args),
    ),
).pipe(Command.withDescription("Load the definitions in a project and report every issue"))
