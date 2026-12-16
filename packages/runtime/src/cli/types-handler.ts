import { Console, Effect, Option, Path } from "effect"
import { commandErrors, fail, note } from "#runtime/cli/flags.ts"
import { generateTypes } from "#runtime/registry/typegen.ts"

export const generateTypesCommand = ({
  dir,
  out,
  check,
}: {
  readonly dir: string
  readonly out: Option.Option<string>
  readonly check: boolean
}) =>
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
  }).pipe(commandErrors())
