import type { SkillFileInput, SkillsNamespace } from "@standardagents/spec"
import { Array as Arr, Context, Effect, Predicate } from "effect"
import * as Skill from "effect/ai/Skill"
import { mapStrings, redactor } from "#runtime/execution/redact.ts"
import { InvalidArguments, invalid, loneSurrogate } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { principalOf, SkillStore } from "#runtime/store/SkillStore.ts"
import type { Pack } from "#runtime/store/SkillStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { someIndex } from "#runtime/untrusted.ts"

// M7 design note rule 16 and decision 4: a skill holds at most 100 files and 4 MiB of UTF-8 content.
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
    bytes += encoder.encode(content).byteLength
    if (bytes > MAX_BYTES) {
      return refuse(`a skill holds at most ${MAX_BYTES} bytes of UTF-8 content`)
    }
    paths.add(normalized)
    copied.push({ path: normalized, content })
  }
  return paths.has("SKILL.md") && Arr.isArrayNonEmpty(copied) ? copied : refuse("a skill needs a SKILL.md at its root")
}

// Rule 16: effect/ai/Skill parses the frontmatter with effect/encoding/Yaml and checks the name and description. The
// description must hold more than white space, and a version must be a non-empty string. Identity is the name alone.
const parsePack = (files: Pack["files"]) =>
  Effect.gen(function* () {
    const skillMd = files.find((file) => file.path === "SKILL.md")?.content ?? ""
    const { frontmatter } = yield* Effect.mapError(Skill.fromFiles({ "SKILL.md": skillMd }), (error) =>
      refuse(`SKILL.md has no valid frontmatter: ${error.message}`),
    )
    const { name, description, version } = frontmatter
    if (description.trim() === "") {
      return yield* refuse("the SKILL.md description holds only white space")
    }
    if (version !== undefined && (typeof version !== "string" || version === "")) {
      return yield* refuse("the SKILL.md version must be a non-empty string")
    }
    return { name, description, version, files } satisfies Pack
  })

// The files are taken when this is called, and the frontmatter is parsed when the effect runs.
export const takePack = (files: unknown): Effect.Effect<Pack, InvalidArguments> => {
  const copied = copyFiles(files)
  return copied instanceof InvalidArguments ? Effect.fail(copied) : parsePack(copied)
}

const XML: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }
const escapeXml = (text: string) => text.replaceAll(/[&<>"']/gu, (char) => XML[char] ?? char)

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
      const pack = takePack(files)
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
