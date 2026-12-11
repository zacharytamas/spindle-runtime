import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { attempt } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { library, pack, seedSkill, skillsLayer, systemText } from "#runtime/test/execution/skill-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

it.effect("owners see their own library plus shared skills and an ownerless thread sees only local skills", () =>
  Effect.gen(function* () {
    const alice = yield* library("key:alice")
    const bob = yield* library("key:bob")
    const local = yield* library(null)
    for (const [skills, name] of [
      [alice, "alice-guide"],
      [bob, "bob-guide"],
      [local, "local-guide"],
    ] as const) {
      yield* Effect.promise(() => skills.install(pack(name)))
    }
    yield* seedSkill("shared", "handbook", "Shared handbook")
    for (const [skills, names, hidden] of [
      [yield* library("key:alice"), ["alice-guide", "handbook"], "bob-guide"],
      [yield* library("key:bob"), ["bob-guide", "handbook"], "local-guide"],
      [yield* library(null), ["local-guide"], "handbook"],
    ] as const) {
      yield* Effect.promise(async () => {
        expect((await skills.list()).map((s) => s.name).toSorted()).toEqual(names)
        await expect(skills.get(hidden)).resolves.toBeNull()
        await expect(skills.readFile(hidden, "references/example.txt")).resolves.toBeNull()
      })
    }
    yield* Effect.promise(async () => {
      await expect(alice.setEnabled("bob-guide", false)).resolves.toBe(false)
      await expect(alice.remove("bob-guide")).resolves.toBe(false)
      await expect(bob.get("bob-guide")).resolves.toMatchObject({ metadata: { enabled: true } })
    })
  }).pipe(Effect.provide(skillsLayer)),
)

it.effect("a disabled private copy shadows the shared skill until the owner removes it", () =>
  Effect.gen(function* () {
    const skills = yield* library()
    yield* seedSkill("shared", "handbook", "Shared handbook")
    const files = pack("handbook", "Private handbook")
    yield* Effect.promise(async () => {
      await expect(skills.install(files)).resolves.toMatchObject({ name: "handbook", enabled: true })
      await expect(skills.list()).resolves.toMatchObject([{ description: "Private handbook" }])
      await expect(skills.setEnabled("handbook", false)).resolves.toBe(true)
      await expect(skills.list()).resolves.toEqual([])
      await expect(skills.list({ includeDisabled: true })).resolves.toMatchObject([
        { description: "Private handbook", enabled: false },
      ])
      await expect(skills.get("handbook")).resolves.toMatchObject({ skillMd: files[0].content })
      await expect(skills.readFile("handbook", files[1].path)).resolves.toBe(files[1].content)
      await expect(skills.remove("handbook")).resolves.toBe(true)
      await expect(skills.list()).resolves.toMatchObject([{ description: "Shared handbook", enabled: true }])
    })
  }).pipe(Effect.provide(skillsLayer)),
)

it.effect("a tenant cannot enable, disable or remove a shared-only skill", () =>
  Effect.gen(function* () {
    const skills = yield* library()
    yield* seedSkill("shared", "handbook", "Shared handbook")
    yield* Effect.promise(async () => {
      for (const enabled of [false, true]) {
        await expect(attempt(() => skills.setEnabled("handbook", enabled))).resolves.toBe("SkillUnauthorized")
      }
      await expect(attempt(() => skills.remove("handbook"))).resolves.toBe("SkillUnauthorized")
      await expect(skills.get("handbook")).resolves.toMatchObject({
        metadata: { enabled: true, description: "Shared handbook" },
      })
    })
  }).pipe(Effect.provide(skillsLayer)),
)

it.effect("missing skills and files return empty results, and missing mutations return false", () =>
  Effect.gen(function* () {
    const skills = yield* library()
    yield* Effect.promise(async () => {
      await expect(skills.list()).resolves.toEqual([])
      await expect(skills.get("missing")).resolves.toBeNull()
      await expect(skills.readFile("missing", "SKILL.md")).resolves.toBeNull()
      await expect(skills.setEnabled("missing", true)).resolves.toBe(false)
      await expect(skills.remove("missing")).resolves.toBe(false)
    })
  }).pipe(Effect.provide(skillsLayer)),
)

it.effect("the provider sees only enabled names and escaped descriptions, with sources loaded on demand", () => {
  const provider = new ScriptedProvider([{ text: "empty" }, { text: "ready" }])
  return Effect.gen(function* () {
    const owner = "key:alice"
    const { id } = yield* createThread("assistant", { owner })
    yield* sendMessage(id, "before install")
    const before = systemText(provider, 0)
    expect(before).toBe("Answer questions.")
    const description = `Read <docs> & "reviewer's" notes`
    const files = yield* seedSkill("owner", "review-guide", description, owner)
    yield* seedSkill("owner", "hidden-guide", "Hidden description", owner, false)
    yield* sendMessage(id, "after install")
    const after = systemText(provider, 1)
    expect.assert(after)
    expect(after.match(/<available_skills>/gu)).toHaveLength(1)
    const block = /<available_skills>(?<skills>[\s\S]*?)<\/available_skills>/u.exec(after)?.groups?.skills
    expect(block).toContain("review-guide")
    expect(block).toMatch(/Read &lt;docs&gt; &amp; &quot;reviewer(?:&apos;|&#39;|&#x27;)s&quot; notes/u)
    for (const withheld of [
      "Private instructions",
      "0.1.0-private",
      "Example for",
      "references/example.txt",
      "hidden-guide",
      "Hidden description",
    ]) {
      expect(after).not.toContain(withheld)
    }
    const { skills } = yield* stateAtRest(id)
    yield* Effect.promise(async () => {
      await expect(skills.get("review-guide")).resolves.toMatchObject({
        metadata: { name: "review-guide", description },
        skillMd: files[0].content,
      })
      await expect(skills.readFile("review-guide", files[1].path)).resolves.toBe(files[1].content)
      await expect(skills.readFile("review-guide", "absent")).resolves.toBeNull()
      await expect(skills.readFile("review-guide", "../SKILL.md")).resolves.toBeNull()
    })
  }).pipe(Effect.provide(makeLayer({ provider, prompt: { prompt: "Answer questions." } })))
})

it.effect("final redaction finds a held secret that holds & in the escaped skill description", () => {
  const provider = new ScriptedProvider([{ text: "ready" }])
  return Effect.gen(function* () {
    const owner = "key:alice"
    const held = "alpha&bravo-4417"
    const { id } = yield* createThread("assistant", { owner })
    const state = yield* stateAtRest(id)
    yield* Effect.promise(() => state.setEnv("SKILL_TOKEN", held, { type: "secret" }))
    yield* seedSkill("owner", "token-guide", `Use ${held} here`, owner)
    yield* sendMessage(id, "hello")
    const system = systemText(provider, 0)
    expect(system).toContain("<description>Use [redacted] here</description>")
    expect(system).not.toContain("alpha&amp;bravo-4417")
  }).pipe(Effect.provide(makeLayer({ provider, prompt: { prompt: "Answer questions." } })))
})
