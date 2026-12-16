import { Console, Effect, FileSystem, Option, Path } from "effect"
import { openKeyedDatabase } from "#runtime/cli/database.ts"
import { commandErrors, fail, note } from "#runtime/cli/flags.ts"
import { takePack } from "#runtime/execution/skills.ts"
import { principalOf, shared, SkillStore } from "#runtime/store/SkillStore.ts"
import type { Principal } from "#runtime/store/SkillStore.ts"

export interface LibraryFlags {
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
    const content = yield* Effect.try({
      try: () => utf8.decode(bytes),
      catch: () => `${entry} is not valid UTF-8`,
    }).pipe(Effect.catch((error) => fail(error)))
    files.push({ path: entry.split(path.sep).join("/"), content })
  }
  return files
})

export const installSkill = (flags: LibraryFlags & { readonly dir: string }) =>
  withLibrary(flags, (skills, principal) =>
    Effect.gen(function* () {
      const pack = yield* takePack(yield* readPack(flags.dir))
      const installed = yield* skills.install(principal, pack)
      yield* note(`installed the skill ${installed.name}`)
    }),
  )

export const listSkills = (flags: LibraryFlags) =>
  withLibrary(flags, (skills, principal) =>
    Effect.flatMap(skills.listOwn(principal), (listed) =>
      Effect.forEach(
        listed,
        (skill) => Console.log(`${skill.name}\t${skill.enabled ? "enabled" : "disabled"}\t${skill.description}`),
        { concurrency: 1, discard: true },
      ),
    ),
  )

const changed = (name: string) => (found: boolean) =>
  found ? Effect.void : fail(`the library holds no skill named ${name}`)

export const enableSkill = (enabled: boolean) => (flags: LibraryFlags & { readonly name: string }) =>
  withLibrary(flags, (skills, principal) =>
    Effect.flatMap(skills.setEnabled(principal, flags.name, enabled), changed(flags.name)),
  )

export const removeSkill = (flags: LibraryFlags & { readonly name: string }) =>
  withLibrary(flags, (skills, principal) => Effect.flatMap(skills.remove(principal, flags.name), changed(flags.name)))
