import type { SkillFileInput } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

export const pack = (name: string, description = "Review the changes"): [SkillFileInput, SkillFileInput] => [
  {
    path: "SKILL.md",
    content: `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: "0.1.0-private"\n---\nPrivate instructions for ${name}.`,
  },
  { path: "references/example.txt", content: `Example for ${name}: ${description}` },
]

export const skillsLayer = makeLayer({ provider: new ScriptedProvider([]) })

export const library = Effect.fn(function* (owner: string | null = "key:alice") {
  const { id } = yield* createThread("assistant", { owner })
  return (yield* stateAtRest(id)).skills
})

// Seed independently of install, so scope, disclosure and reads can each be tested on their own.
export const seedSkill = Effect.fn(function* (
  scope: "owner" | "shared" | "local",
  name: string,
  description: string,
  owner = "",
  enabled = true,
) {
  const sql = yield* SqlClient
  const id = crypto.randomUUID()
  const files = pack(name, description)
  yield* sql`INSERT INTO skills(id,scope,owner_id,name,description,enabled,updated_at)
    VALUES (${id},${scope},${owner},${name},${description},${Number(enabled)},1)`
  for (const file of files) {
    yield* sql`INSERT INTO skill_files(skill_id,path,content) VALUES (${id},${file.path},${file.content})`
  }
  return files
})

export const systemText = (provider: ScriptedProvider, index: number) =>
  provider.requests[index]?.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n")
