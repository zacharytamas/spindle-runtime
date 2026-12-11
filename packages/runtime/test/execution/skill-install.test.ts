import { expect, it } from "@effect/vitest"
import type { SkillFileInput } from "@standardagents/spec"
import { Effect } from "effect"
import { attempt } from "#conformance/scenarios/harness.ts"
import { classify, family, secret } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { library, pack, skillsLayer } from "#runtime/test/execution/skill-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"

const name = "review-guide"
const extra = (path: string, content = "") => ({ path, content })
const withPath = (path: string) => [...pack(name), extra(path)]
// A SKILL.md whose YAML double-quoted scalars hold escapes, which only the parsed frontmatter decodes.
const frontmatter = (description: string, version = "1.0") =>
  extra("SKILL.md", `---\nname: ${name}\ndescription: "${description}"\nversion: "${version}"\n---\nBody`)
// Content that fills the 4 MiB cap exactly, so only the bytes of the paths take the pack past it.
const contentAtCap = () => {
  const files = pack(name)
  const used = files.reduce((sum, file) => sum + new TextEncoder().encode(file.content).byteLength, 0)
  return [...files, extra("large", "a".repeat(4 * 1024 * 1024 - used))]
}

const invalid: [string, () => SkillFileInput[]][] = [
  ["no root SKILL.md", () => [extra("nested/SKILL.md", pack(name)[0].content)]],
  ["malformed YAML frontmatter", () => [extra("SKILL.md", "---\nname: [\ndescription: test\n---\nBody")]],
  ["an invalid frontmatter name", () => pack("review--guide")],
  ["a frontmatter name of 65 characters", () => pack("a".repeat(65))],
  ["a whitespace-only description", () => pack(name, "   ")],
  ["a POSIX absolute path", () => withPath("/outside")],
  ["a drive-absolute path", () => withPath("C:/outside")],
  ["a path escaping the pack", () => withPath("../outside")],
  ["duplicate normalized paths", () => withPath("./references/example.txt")],
  ["101 files", () => [...pack(name), ...Array.from({ length: 99 }, (_, i) => extra(`f${i}`))]],
  ["more than 4 MiB of UTF-8 text", () => [...pack(name), extra("large", "é".repeat(2 * 1024 * 1024))]],
  ["4 MiB of content whose paths take it past the cap", () => contentAtCap()],
  ["a description of 1,025 code points", () => pack(name, "😀".repeat(1025))],
  ["a lone surrogate decoded from the description", () => [frontmatter(String.raw`bad \uD800 text`)]],
  ["a lone surrogate decoded from the version", () => [frontmatter("Plain", String.raw`1.0-\uDC00`)]],
]

for (const [invalidity, files] of invalid) {
  it.effect(`rejects ${invalidity} with InvalidArguments`, () =>
    Effect.gen(function* () {
      const skills = yield* library()
      expect(yield* Effect.promise(() => attempt(() => skills.install(files())))).toBe("InvalidArguments")
      expect(yield* Effect.promise(() => skills.list({ includeDisabled: true }))).toEqual([])
    }).pipe(Effect.provide(skillsLayer)),
  )
}

it.effect("a refused replacement preserves the disabled skill and its files", () =>
  Effect.gen(function* () {
    const skills = yield* library()
    const original = pack(name)
    const replacement = [...pack(name, "New description"), extra("new"), extra("../escape")]
    yield* Effect.promise(async () => {
      await expect(skills.install(original)).resolves.toMatchObject({ name, enabled: true })
      await expect(skills.setEnabled(name, false)).resolves.toBe(true)
      const before = await skills.get(name)
      expect(before).toMatchObject({ metadata: { enabled: false }, skillMd: original[0].content })
      await expect(attempt(() => skills.install(replacement))).resolves.toBe("InvalidArguments")
      await expect(skills.get(name)).resolves.toEqual(before)
      await expect(skills.readFile(name, original[1].path)).resolves.toBe(original[1].content)
      await expect(skills.readFile(name, "new")).resolves.toBeNull()
    })
  }).pipe(Effect.provide(skillsLayer)),
)

it.effect("a replacement of a disabled skill stores the new body, drops obsolete files and enables the skill", () =>
  Effect.gen(function* () {
    const skills = yield* library()
    const [original, obsolete] = pack(name)
    const [replaced] = pack(name, "New description")
    const body = { ...replaced, content: replaced.content.replace("Private instructions", "Replaced instructions") }
    const files = ["SKILL.md", "notes/new.txt"]
    yield* Effect.promise(async () => {
      await expect(skills.install([original, obsolete])).resolves.toMatchObject({ name, enabled: true })
      await expect(skills.setEnabled(name, false)).resolves.toBe(true)
      await expect(skills.install([body, extra("notes/new.txt", "new notes")])).resolves.toMatchObject({
        name,
        description: "New description",
        enabled: true,
        files,
      })
      await expect(skills.get(name)).resolves.toMatchObject({
        metadata: { enabled: true, description: "New description", files },
        skillMd: body.content,
      })
      await expect(skills.readFile(name, obsolete.path)).resolves.toBeNull()
      await expect(skills.readFile(name, "notes/new.txt")).resolves.toBe("new notes")
      await expect(skills.list()).resolves.toMatchObject([{ name, enabled: true }])
    })
  }).pipe(Effect.provide(skillsLayer)),
)

for (const field of ["path", "content"] as const) {
  it.effect(`refuses a held secret in a bundled file's ${field} without installing the pack`, () =>
    Effect.gen(function* () {
      const { root, live, own } = yield* family
      const target = field === "path" ? root : live
      const files = [...pack(name), { ...extra("notes.txt", "notes"), [field]: `notes-${secret}` }]
      yield* Effect.promise(async () => {
        await classify(root)
        await expect(attempt(() => target.skills.install(files))).resolves.toBe("SecretInValue")
        await expect((field === "path" ? root : own).skills.get(name)).resolves.toBeNull()
      })
    }).pipe(Effect.provide(treeSetup().layer)),
  )
}

it.effect("accepts a SKILL.md that begins with a byte order mark, as effect/ai/Skill does", () =>
  Effect.gen(function* () {
    const skills = yield* library()
    const [skillMd, example] = pack(name)
    const files = [{ ...skillMd, content: `\uFEFF${skillMd.content}` }, example]
    yield* Effect.promise(() => expect(skills.install(files)).resolves.toMatchObject({ name }))
  }).pipe(Effect.provide(skillsLayer)),
)

it.effect("accepts a description of 1,024 code points that takes 2,048 UTF-16 units", () =>
  Effect.gen(function* () {
    const skills = yield* library()
    const description = "😀".repeat(1024)
    yield* Effect.promise(() => expect(skills.install(pack(name, description))).resolves.toMatchObject({ description }))
  }).pipe(Effect.provide(skillsLayer)),
)

for (const field of ["description", "version"] as const) {
  it.effect(`refuses a held secret that only the parsed ${field} spells`, () =>
    Effect.gen(function* () {
      const { root, live, own } = yield* family
      // The last character of the secret is written as a YAML escape, so no source file holds the secret.
      const escaped = `${secret.slice(0, -1)}\\x${secret.codePointAt(secret.length - 1)?.toString(16)}`
      const skillMd = field === "description" ? frontmatter(escaped) : frontmatter("Plain", escaped)
      expect(skillMd.content).not.toContain(secret)
      yield* Effect.promise(async () => {
        await classify(root)
        await expect(attempt(() => live.skills.install([skillMd]))).resolves.toBe("SecretInValue")
        await expect(own.skills.get(name)).resolves.toBeNull()
      })
    }).pipe(Effect.provide(treeSetup().layer)),
  )
}

it.effect("a refusal that quotes a path holding a held secret redacts it", () =>
  Effect.gen(function* () {
    const { root } = yield* family
    yield* Effect.promise(async () => {
      await classify(root)
      const error: unknown = await root.skills
        .install([...pack(name), extra(`../${secret}`)])
        .catch((error_: unknown) => error_)
      expect(error).toMatchObject({ _tag: "InvalidArguments" })
      expect(JSON.stringify(error)).not.toContain(secret)
      await expect(root.skills.get(name)).resolves.toBeNull()
    })
  }).pipe(Effect.provide(treeSetup().layer)),
)
