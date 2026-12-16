import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"

// M7 design note rule 17: an administrator's direct access to one library. A skill command loads no project, so it
// binds none (server rule 23).
const libraryFlags = {
  shared: Flag.Boolean("shared").pipe(
    Flag.withDefault(false),
    Flag.withDescription("The shared library every API-key owner sees"),
  ),
  owner: Flag.String("owner").pipe(
    Flag.optional,
    Flag.withDescription("The private library of this thread owner, such as key:alice"),
  ),
  local: Flag.Boolean("local").pipe(
    Flag.withDefault(false),
    Flag.withDescription("The library of the threads a CLI command creates"),
  ),
  db: Flag.String("db").pipe(Flag.withDescription("The SQLite database file the server serves")),
}

const installCommand = Command.make(
  "install",
  { ...libraryFlags, dir: Argument.String("dir").pipe(Argument.withDescription("The folder that holds SKILL.md")) },
  (flags) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/skill-handler.ts")),
      ({ installSkill }) => installSkill(flags),
    ),
).pipe(Command.withDescription("Install or replace a skill, named by its SKILL.md frontmatter"))

const listCommand = Command.make("list", libraryFlags, (flags) =>
  Effect.flatMap(
    Effect.promise(() => import("#runtime/cli/skill-handler.ts")),
    ({ listSkills }) => listSkills(flags),
  ),
).pipe(Command.withDescription("List the skills the library itself holds, disabled ones included"))

const nameArgs = { ...libraryFlags, name: Argument.String("name").pipe(Argument.withDescription("The skill's name")) }

export const skillCommand = Command.make("skill").pipe(
  Command.withSubcommands([
    installCommand,
    listCommand,
    Command.make("enable", nameArgs, (flags) =>
      Effect.flatMap(
        Effect.promise(() => import("#runtime/cli/skill-handler.ts")),
        ({ enableSkill }) => enableSkill(true)(flags),
      ),
    ).pipe(Command.withDescription("Enable a skill")),
    Command.make("disable", nameArgs, (flags) =>
      Effect.flatMap(
        Effect.promise(() => import("#runtime/cli/skill-handler.ts")),
        ({ enableSkill }) => enableSkill(false)(flags),
      ),
    ).pipe(Command.withDescription("Disable a skill, keeping it")),
    Command.make("remove", nameArgs, (flags) =>
      Effect.flatMap(
        Effect.promise(() => import("#runtime/cli/skill-handler.ts")),
        ({ removeSkill }) => removeSkill(flags),
      ),
    ).pipe(Command.withDescription("Remove a skill and its files")),
  ]),
  Command.withDescription("Manage the Agent Skills libraries that threads read"),
)
