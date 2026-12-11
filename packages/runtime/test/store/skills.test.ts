import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import { external } from "#runtime/store/model.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { seedSkill, skillsLayer } from "#runtime/test/execution/skill-fixtures.ts"

it.effect("migration 0033 ties bundled files to the principal's copy of a skill", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const { default: migration } = yield* Effect.promise(() => import("#runtime/store/migrations/0033_skills.ts"))
    const migrate: Effect.Effect<void, unknown, SqlClient> = migration
    yield* sql`PRAGMA foreign_keys = ON`
    yield* migrate
    yield* seedSkill("shared", "handbook", "Shared handbook")
    const privateFiles = yield* seedSkill("owner", "handbook", "Private handbook", "key:alice")
    yield* sql`DELETE FROM skills WHERE scope='shared' AND name='handbook'`
    expect(yield* sql`SELECT path,content FROM skill_files ORDER BY path`).toEqual(privateFiles)
  }).pipe(Effect.provide(SqliteLive({ filename: ":memory:" }))),
)

it.effect("the registered skill library leaves the rendered prompt intact when every visible skill is disabled", () =>
  Effect.gen(function* () {
    const { SkillStore } = yield* Effect.promise(() => import("#runtime/store/SkillStore.ts"))
    expect((yield* Effect.serviceOption(SkillStore))._tag).toBe("Some")
    const { appendAmbientSkills } = yield* Effect.promise(() => import("#runtime/execution/skills.ts"))
    const existing = "Keep this paragraph.\n\n"
    yield* seedSkill("owner", "hidden", "Disabled", "key:alice", false)
    const rendered: Effect.Effect<string, unknown, Stores> = appendAmbientSkills(existing, "key:alice", external)
    expect(yield* rendered).toBe(existing)
  }).pipe(Effect.provide(skillsLayer)),
)
