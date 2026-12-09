import { expect } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { credential, json, open } from "#runtime/test/server/app.ts"

const nullableText = z.string().nullable()
const backing = z.enum(["human", "prompt", "handler"]).optional()
const entry = z.strictObject({
  id: z.string(),
  agent_id: z.string(),
  user_id: nullableText,
  parent: nullableText,
  tags: z.array(z.string()),
  terminated: z.number().nullable(),
  created_at: z.number().int(),
  last_activity_at: z.number().int(),
  last_message_preview: nullableText,
  last_message_at: z.number().int().nullable(),
  status: z.enum(["idle", "running", "failed"]),
  status_reason: nullableText,
  agent: z.strictObject({
    name: z.string(),
    title: z.string(),
    description: z.string().optional(),
    icon: z.string().optional(),
    side_a_backing: backing,
    side_b_backing: backing,
  }),
})
const list = z.strictObject({ threads: z.array(entry), total: z.number().int(), hasMore: z.boolean() })

export const listing = Effect.gen(function* () {
  const { id, handle } = yield* open({ prefix: "/svc" })
  const sql = yield* SqlClient
  // The shared HTTP harness creates a thread for single-thread routes. Each listing fixture supplies its own population.
  yield* sql`DELETE FROM threads WHERE id=${id}`
  const { key, headers } = yield* credential
  const get = (query = "", init?: RequestInit) =>
    Effect.promise(() => handle(new Request(`http://test/svc/threads${query}`, init ?? { headers })))
  const page = Effect.fn(function* (query = "") {
    const response = yield* get(query)
    expect(response.status, `GET /svc/threads${query}`).toBe(200)
    return list.parse(yield* json(response))
  })
  const scope = (value: "owner" | "admin") => sql`UPDATE api_keys SET scope=${value} WHERE name='operator'`
  return { sql, key, get, page, scope }
})

export const thread = (
  id: string,
  {
    agent = "assistant",
    owner = null,
    parent = null,
    created = 1_999_999,
  }: { agent?: string; owner?: string | null; parent?: string | null; created?: number } = {},
) =>
  SqlClient.use(
    (sql) =>
      sql`INSERT INTO threads(id, agent_id, arguments, owner, parent_id, created_at)
      VALUES (${id}, ${agent}, '{}', ${owner}, ${parent}, ${created})`,
  )
