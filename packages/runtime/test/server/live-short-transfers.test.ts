import { expect } from "@effect/vitest"
import { defineAgent, defineTool } from "@standardagents/spec"
import { Effect } from "effect"
import { z } from "zod"
import { ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { calls } from "#runtime/test/execution/upward-fixtures.ts"
import { json } from "#runtime/test/server/app.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import { chunks, content, finish, liveServer, records, transcript } from "#runtime/test/server/live-frame-fixtures.ts"
import { bearer, openStream, path, prefix, streamTest } from "#runtime/test/server/stream-fixtures.ts"

const report = defineTool({
  description: "Report the region and code",
  execute: async (state) => ok(`because ${await state.env("REGION")} CODE=${await state.env("CODE")}`),
})
const streamChild = Effect.fn(function* (provider: ScriptedProvider) {
  const s = yield* liveServer({
    provider,
    tools: { report },
    agent: { env: { REGION: "us", CODE: "1" } },
    side: { subagents: [{ agent: "worker", immediate: true, scopedEnv: ["REGION", "CODE"] }] },
    agents: [
      defineAgent({ name: "worker", sideA: { prompt: "assistant", stopOnResponse: true }, sideB: { human: true } }),
    ],
  })
  const headers = bearer(s.key)
  const created = yield* s.request(`${prefix}/threads`, writeBody("POST", { agent_id: "assistant" }, headers))
  expect(created.status).toBe(200)
  const { threadId } = z.object({ threadId: z.string() }).parse(yield* json(created))
  const [child] = yield* s.sql<{ id: string }>`SELECT id FROM threads WHERE parent_id=${threadId}`
  expect.assert(child)
  yield* until(
    "child initialization to settle",
    Effect.map(
      s.sql`SELECT 1 FROM threads WHERE id=${child.id} AND initialized_at IS NOT NULL AND run_state='idle'`,
      (rows) => rows.length === 1,
    ),
  )
  const peer = yield* openStream(s.port, path(child.id), s.key)
  const opening = yield* nextFrame(peer, "child status")
  expect(opening).toMatchObject({ type: "thread_status", status: { state: "idle" } })
  const post = s.request(
    `${prefix}/threads/${child.id}/messages`,
    writeBody("POST", { role: "user", content: "go" }, headers),
  )
  const read = Effect.gen(function* () {
    const inbound = yield* receipt(yield* post)
    return yield* transcript(peer, inbound)
  })
  return { sql: s.sql, id: child.id, read }
})

streamTest(
  "a child's live WebSocket and stored tool result redact both short transfers and preserve because",
  Effect.gen(function* () {
    const provider = new ScriptedProvider([
      calls("report"),
      { chunks: [content("because u"), content("s CODE="), content("1"), finish] },
    ])
    const child = yield* streamChild(provider)
    const frames = yield* child.read
    const tool = yield* child.sql`SELECT content FROM messages WHERE thread_id=${child.id} AND role='tool'`
    const expected = "because [redacted] CODE=[redacted]"
    expect.soft(chunks(frames, "message_chunk")).toBe(expected)
    expect.soft(tool).toEqual([{ content: expected }])
  }),
)

const examples = [
  ["𐐀us us𐐀 us.", "𐐀us us𐐀 [redacted]."],
  ['CODE="1"', 'CODE="[redacted]"'],
  ["CODE   =   1", "CODE   =   [redacted]"],
] as const

streamTest(
  "message_chunk frames match batch redaction at every UTF-16 split",
  Effect.gen(function* () {
    const replies = examples.flatMap(([raw]) =>
      Array.from({ length: raw.length + 1 }, (_, at) => ({
        chunks: [content(raw.slice(0, at)), content(raw.slice(at)), finish],
      })),
    )
    const child = yield* streamChild(new ScriptedProvider(replies))
    for (const [raw, expected] of examples) {
      const batches = new Set<string>()
      for (let at = 0; at <= raw.length; at++) {
        const frames = yield* child.read
        const final = records(frames).findLast(({ data }) => data.role === "assistant" && data.status === "completed")
        expect.assert(final, `completed response for ${raw} split at ${at}`)
        const [stored] = yield* child.sql<{
          content: string
        }>`SELECT content FROM messages WHERE id=${final.message_id}`
        expect.assert(stored)
        expect(chunks(frames, "message_chunk"), `${raw}, UTF-16 split ${at}`).toBe(stored.content)
        batches.add(stored.content)
      }
      // Two raw outputs would also agree at every split.
      expect.soft([...batches], raw).toEqual([expected])
    }
  }),
)
