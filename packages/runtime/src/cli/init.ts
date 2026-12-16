import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"

export const initCommand = Command.make(
  "init",
  {
    dir: Argument.String("dir").pipe(
      Argument.withDescription("Directory to create or populate with a starter agent project"),
      Argument.withDefault("."),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Agent name in snake_case (defaults to the target directory name)"),
      Flag.optional,
    ),
    provider: Flag.Literals("provider", ["openrouter", "openai-compatible", "anthropic"]).pipe(
      Flag.withDescription("Built-in provider for agents/models/default.ts"),
      Flag.withDefault("openrouter"),
    ),
    model: Flag.String("model").pipe(
      Flag.withDescription("Default model ID for agents/models/default.ts"),
      Flag.optional,
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Overwrite existing files in the target directory"),
      Flag.withDefault(false),
    ),
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/init-handler.ts")),
      ({ initProject }) => initProject(args),
    ),
).pipe(Command.withDescription("Scaffold a new Standard Agent Specification project"))
