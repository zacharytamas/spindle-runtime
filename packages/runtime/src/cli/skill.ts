import { Console, Effect, FileSystem, Option, Path } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { commandErrors, fail, note, openKeyedDatabase } from "#runtime/cli/shared.ts"
import { takePack } from "#runtime/execution/skills.ts"
import { principalOf, shared, SkillStore } from "#runtime/store/SkillStore.ts"
import type { Principal } from "#runtime/store/SkillStore.ts"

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

interface LibraryFlags {
  readonly shared: boolean
  readonly owner: Option.Option<string>
  readonly local: boolean
  readonly db: string
}

const principalFrom = ({ shared: isShared, owner, local }: LibraryFlags) => {
  const chosen: Principal[] = []
  if (isShared) {
    chosen.push(shared)
  }
  if (Option.isSome(owner) && owner.value !== "") {
    chosen.push(principalOf(owner.value))
  }
  if (local) {
    chosen.push(principalOf(null))
  }
  const [principal] = chosen
  return chosen.length === 1 && principal !== undefined
    ? Effect.succeed(principal)
    : fail("choose exactly one library: --shared, --owner <id>, or --local")
}

const withLibrary = <A, E>(
  flags: LibraryFlags,
  body: (skills: SkillStore["Service"], principal: Principal) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const principal = yield* principalFrom(flags)
    const path = yield* Path.Path
    const filename = flags.db === ":memory:" ? flags.db : path.resolve(flags.db)
    const library = Effect.flatMap(SkillStore, (skills) => body(skills, principal))
    return yield* library.pipe(Effect.provide(openKeyedDatabase(filename)))
  }).pipe(commandErrors())

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

// Every regular file under the directory, by its path relative to it, as strict UTF-8. The walk follows no link: a link
// or any other kind of entry is refused, so the pack holds only what the folder holds. The folder's own name plays no
// part.
const readPack = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(dir)
  const files: { path: string; content: string }[] = []
  for (const entry of (yield* fs.readDirectory(root, { recursive: true })).toSorted()) {
    const full = path.join(root, entry)
    const { type } = yield* fs.lstat(full)
    if (type === "Directory") {
      continue
    }
    if (type !== "File") {
      return yield* fail(`${entry} is a ${type}, and a skill pack holds only folders and regular files`)
    }
    const bytes = yield* fs.readFile(full)
    const content = yield* Effect.option(Effect.try(() => utf8.decode(bytes)))
    if (Option.isNone(content)) {
      return yield* fail(`${entry} is not valid UTF-8`)
    }
    files.push({ path: entry.split(path.sep).join("/"), content: content.value })
  }
  return files
})

const installCommand = Command.make(
  "install",
  { ...libraryFlags, dir: Argument.String("dir").pipe(Argument.withDescription("The folder that holds SKILL.md")) },
  (flags) =>
    withLibrary(flags, (skills, principal) =>
      Effect.gen(function* () {
        const pack = yield* takePack(yield* readPack(flags.dir))
        const installed = yield* skills.install(principal, pack)
        yield* note(`installed the skill ${installed.name}`)
      }),
    ),
).pipe(Command.withDescription("Install or replace a skill, named by its SKILL.md frontmatter"))

const listCommand = Command.make("list", libraryFlags, (flags) =>
  withLibrary(flags, (skills, principal) =>
    Effect.flatMap(skills.list(principal, true), (listed) =>
      Effect.forEach(
        listed,
        (skill) => Console.log(`${skill.name}\t${skill.enabled ? "enabled" : "disabled"}\t${skill.description}`),
        { concurrency: 1, discard: true },
      ),
    ),
  ),
).pipe(Command.withDescription("List the skills a library holds, disabled ones included"))

const nameArgs = { ...libraryFlags, name: Argument.String("name").pipe(Argument.withDescription("The skill's name")) }

const changed = (name: string) => (found: boolean) =>
  found ? Effect.void : fail(`the library holds no skill named ${name}`)

const enabling = (enabled: boolean) => (flags: LibraryFlags & { readonly name: string }) =>
  withLibrary(flags, (skills, principal) =>
    Effect.flatMap(skills.setEnabled(principal, flags.name, enabled), changed(flags.name)),
  )

export const skillCommand = Command.make("skill").pipe(
  Command.withSubcommands([
    installCommand,
    listCommand,
    Command.make("enable", nameArgs, enabling(true)).pipe(Command.withDescription("Enable a skill")),
    Command.make("disable", nameArgs, enabling(false)).pipe(Command.withDescription("Disable a skill, keeping it")),
    Command.make("remove", nameArgs, (flags) =>
      withLibrary(flags, (skills, principal) =>
        Effect.flatMap(skills.remove(principal, flags.name), changed(flags.name)),
      ),
    ).pipe(Command.withDescription("Remove a skill and its files")),
  ]),
  Command.withDescription("Manage the Agent Skills libraries that threads read"),
)
