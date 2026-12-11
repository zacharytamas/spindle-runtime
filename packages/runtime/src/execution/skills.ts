import type { SkillFileInput, SkillsNamespace } from "@standardagents/spec"
import { Array as Arr, Context, Effect, Predicate, Result, Schema } from "effect"
import * as Skill from "effect/ai/Skill"
import * as Yaml from "effect/encoding/Yaml"
import { escapeXml, mapStrings, redactor } from "#runtime/execution/redact.ts"
import { InvalidArguments, invalid, loneSurrogate } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { principalOf, SkillStore } from "#runtime/store/SkillStore.ts"
import type { Pack } from "#runtime/store/SkillStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { someIndex } from "#runtime/untrusted.ts"

// M7 design note rule 16 and decision 4: a skill holds at most 100 files and 4 MiB of UTF-8, its paths counted with
// its content, so the cap bounds what is stored.
const MAX_FILES = 100
const MAX_BYTES = 4 * 1024 * 1024
const DRIVE = /^[A-Za-z]:/u
const encoder = new TextEncoder()

// Rule 16: one optional leading ./ is dropped, and a path that is empty, absolute, drive-absolute, holds a backslash,
// NUL, or lone surrogate, ends in /, or has an empty, . or .. segment is refused. A read with such a path finds nothing.
export const normalizePath = (path: string) => {
  const relative = path.startsWith("./") ? path.slice(2) : path
  const refused =
    DRIVE.test(relative) ||
    relative.includes("\\") ||
    relative.includes("\0") ||
    loneSurrogate.test(relative) ||
    someIndex(relative.split("/"), (segment) => segment === "" || segment === "." || segment === "..")
  return refused ? undefined : relative
}

const refuse = (message: string) => new InvalidArguments({ message })

// Rule 16: the files are copied as the call gives them, before any write, into normalized { path, content } pairs.
const copyFiles = (files: unknown): Pack["files"] | InvalidArguments => {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) {
    return refuse(`install takes an array of 1 to ${MAX_FILES} files`)
  }
  const copied: SkillFileInput[] = []
  const paths = new Set<string>()
  let bytes = 0
  for (const file of files as unknown[]) {
    const path: unknown = Predicate.isObject(file) ? Reflect.get(file, "path") : undefined
    const content: unknown = Predicate.isObject(file) ? Reflect.get(file, "content") : undefined
    if (typeof path !== "string" || typeof content !== "string") {
      return refuse("each skill file takes a string path and a string content")
    }
    const normalized = normalizePath(path)
    if (normalized === undefined || loneSurrogate.test(content)) {
      return refuse(`the skill file path ${JSON.stringify(path)} is not a relative path of well-formed text`)
    }
    if (paths.has(normalized)) {
      return refuse(`the skill file path ${JSON.stringify(normalized)} appears more than once`)
    }
    bytes += encoder.encode(normalized).byteLength + encoder.encode(content).byteLength
    if (bytes > MAX_BYTES) {
      return refuse(`a skill holds at most ${MAX_BYTES} bytes of UTF-8 paths and content`)
    }
    paths.add(normalized)
    copied.push({ path: normalized, content })
  }
  return paths.has("SKILL.md") && Arr.isArrayNonEmpty(copied) ? copied : refuse("a skill needs a SKILL.md at its root")
}

// The block effect/ai/Skill reads: an optional byte order mark, then YAML between two --- lines.
const FRONTMATTER = /^\uFEFF?---\r?\n(?<yaml>[\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u
const MAX_DESCRIPTION = 1024
const wellFormed = Schema.makeFilter((text: string) => !loneSurrogate.test(text) || "holds a lone surrogate")

// Rule 16: Skill.Frontmatter checks the name and each other field it defines. The description holds more than white
// space and at most 1,024 characters, counted in code points, and a version is a non-empty string. Neither holds a lone
// surrogate, so what is stored is what was decoded.
const Frontmatter = Schema.StructWithRest(
  Schema.Struct({
    ...Skill.Frontmatter.schema.fields,
    description: Schema.String.check(
      wellFormed,
      Schema.makeFilter(
        (text: string) =>
          (text.trim() !== "" && [...text].length <= MAX_DESCRIPTION) ||
          `holds only white space or more than ${MAX_DESCRIPTION} characters`,
      ),
    ),
    version: Schema.optionalKey(Schema.NonEmptyString.check(wellFormed)),
  }),
  Skill.Frontmatter.records,
)
// Like effect/ai/Skill, only JSON values are kept, so .inf and .nan read as null.
const decodeFrontmatter = Schema.decodeUnknownEffect(Schema.fromJsonString(Frontmatter))

// Rule 16: effect/encoding/Yaml parses the frontmatter. Identity is the name alone.
const parsePack = (files: Pack["files"]) =>
  Effect.gen(function* () {
    const skillMd = files.find((file) => file.path === "SKILL.md")?.content ?? ""
    const yaml = FRONTMATTER.exec(skillMd)?.groups?.["yaml"]
    const parsed = yaml === undefined ? undefined : Yaml.parse(yaml)
    if (parsed === undefined || Result.isFailure(parsed)) {
      return yield* refuse("SKILL.md is missing valid YAML frontmatter")
    }
    const json = yield* Effect.try({
      try: () => JSON.stringify(parsed.success),
      catch: () => refuse("SKILL.md frontmatter does not hold JSON values"),
    })
    const { name, description, version } = yield* Effect.mapError(decodeFrontmatter(json), (error) =>
      refuse(`SKILL.md has no valid frontmatter: ${error.message}`),
    )
    return { name, description, version, files } satisfies Pack
  })

// The files are taken when this is called, and the frontmatter is parsed when the effect runs.
export const takePack = (files: unknown): Effect.Effect<Pack, InvalidArguments> => {
  const copied = copyFiles(files)
  return copied instanceof InvalidArguments ? Effect.fail(copied) : parsePack(copied)
}

// Rule 18: the prompt names each enabled skill the thread's principal sees, with its description and nothing else.
// The origin is the run's own, which reads its owner's library without a fence.
export const appendAmbientSkills = (system: string, owner: string | null, _origin: WriteOrigin) =>
  Effect.gen(function* () {
    const skills = yield* (yield* SkillStore).list(principalOf(owner), false)
    if (skills.length === 0) {
      return system
    }
    const entries = skills.map(
      (skill) =>
        `<skill><name>${escapeXml(skill.name)}</name><description>${escapeXml(skill.description)}</description></skill>`,
    )
    const block = `<available_skills>\n${entries.join("\n")}\n</available_skills>`
    return system === "" ? block : `${system}\n\n${block}`
  })

// The members of the state and the bridge that the skills use, so this module needs nothing from thread-state.ts.
interface SkillContext {
  readonly thread: { readonly id: string; readonly owner: string | null }
  readonly services: Context.Context<Stores>
  readonly secrets: { readonly values: ReadonlySet<string> }
}

interface SkillBridge {
  readonly check: () => void
  readonly origin: WriteOrigin
  readonly run: <A, E>(effect: Effect.Effect<A, E, Stores>) => Promise<A>
  readonly read: <A, E>(effect: Effect.Effect<A, E, Stores>) => Promise<A>
}

// Rule 18 and subagents rule C43: what a read returns is redacted with the crossing's full set, read after the data, so
// a value classified after the skill was installed does not cross back. Outside a crossing the set is empty.
const screened = <A, E>(origin: WriteOrigin, effect: Effect.Effect<A, E, Stores>) =>
  Effect.flatMap(effect, (found) =>
    Effect.map(
      RunStore.use((runs) => runs.fullSet(origin)),
      (full) => {
        const redact = redactor(full)
        return mapStrings(found, redact, redact)
      },
    ),
  )

// Rules 15 to 18: the thread's owner names the library. Reads find nothing rather than throw, and each passes the gate
// and the screen, even with nothing to find. Writes are fenced on the thread and screened against its holder's secrets
// inside their transaction.
export const skillMethods = (state: SkillContext, { check, origin, run, read }: SkillBridge): SkillsNamespace => {
  const store = Context.get(state.services, SkillStore)
  const principal = principalOf(state.thread.owner)
  const guard = { threadId: state.thread.id, origin, secrets: state.secrets.values }
  const reading = <A, E>(effect: Effect.Effect<A, E, Stores>) => read(screened(origin, effect))
  return {
    list: async (options) => {
      check()
      return reading(store.list(principal, Predicate.isObject(options) && options.includeDisabled === true))
    },
    get: async (name) => {
      check()
      return reading(typeof name === "string" ? store.get(principal, name) : Effect.succeed(null))
    },
    readFile: async (name, path) => {
      check()
      const normalized = typeof path === "string" ? normalizePath(path) : undefined
      return reading(
        typeof name === "string" && normalized !== undefined
          ? store.readFile(principal, name, normalized)
          : Effect.succeed(null),
      )
    },
    install: async (files) => {
      check()
      // A refusal can quote a path or decoded frontmatter, so its text is redacted with the set the store screens with.
      const pack = Effect.mapError(
        takePack(files),
        (error) => new InvalidArguments({ message: redactor(guard.secrets)(error.message) }),
      )
      return run(Effect.flatMap(pack, (taken) => store.install(principal, taken, guard)))
    },
    setEnabled: async (name, enabled) => {
      check()
      return typeof name === "string" && typeof enabled === "boolean"
        ? run(store.setEnabled(principal, name, enabled, guard))
        : invalid("skills.setEnabled takes a string name and a boolean")
    },
    remove: async (name) => {
      check()
      return typeof name === "string"
        ? run(store.remove(principal, name, guard))
        : invalid("skills.remove takes a string name")
    },
  }
}
