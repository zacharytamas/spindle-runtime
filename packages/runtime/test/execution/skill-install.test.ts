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

const invalid: [string, () => SkillFileInput[]][] = [
  ["no root SKILL.md", () => [extra("nested/SKILL.md", pack(name)[0].content)]],
  ["malformed YAML frontmatter", () => [extra("SKILL.md", "---\nname: [\ndescription: test\n---\nBody")]],
  ["an invalid frontmatter name", () => pack("review--guide")],
  ["a whitespace-only description", () => pack(name, "   ")],
  ["a POSIX absolute path", () => withPath("/outside")],
  ["a drive-absolute path", () => withPath("C:/outside")],
  ["a path escaping the pack", () => withPath("../outside")],
  ["duplicate normalized paths", () => withPath("./references/example.txt")],
  ["101 files", () => [...pack(name), ...Array.from({ length: 99 }, (_, i) => extra(`f${i}`))]],
  ["more than 4 MiB of UTF-8 text", () => [...pack(name), extra("large", "é".repeat(2 * 1024 * 1024))]],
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
