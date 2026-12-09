import { expect } from "@effect/vitest"
import { Clock, Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { makeStreams } from "#runtime/server/connections.ts"
import type { Streams } from "#runtime/server/connections.ts"
import type { Deadline } from "#runtime/store/database.ts"

// M5-12 has no HTTP entry point. Keep the proposed supervisor signature in one place until its service type lands.
type Mark = (
  thread: string,
  options: { streams: Streams; deadline?: Deadline<"deletion deadline"> },
) => Effect.Effect<unknown, unknown>
export const deletion = Effect.fn(function* (streams = makeStreams()) {
  const supervisor: ThreadSupervisor["Service"] & { markForDeletion?: Mark } = yield* ThreadSupervisor
  const mark = supervisor.markForDeletion
  expect.assert(typeof mark === "function", "ThreadSupervisor.markForDeletion must be callable")
  return (id: string, deadline?: Deadline<"deletion deadline">) => mark(id, { streams, ...(deadline && { deadline }) })
})

export const deadlineAfter = (milliseconds: number) =>
  Effect.map(Clock.monotonicTimeNanos, (now) => ({
    at: now + BigInt(milliseconds) * 1_000_000n,
    late: () => "deletion deadline" as const,
  }))

export const expectMembers = Effect.fn(function* (deletionId: string, ids: string[]) {
  const sql = yield* SqlClient
  expect(yield* sql`SELECT thread FROM deletion_members WHERE deletion=${deletionId} ORDER BY thread`).toEqual(
    ids.toSorted().map((thread) => ({ thread })),
  )
  for (const id of ids) {
    expect(yield* sql`SELECT deleting_at, terminated_at, flow_id FROM threads WHERE id=${id}`).toEqual([
      { deleting_at: expect.any(Number), terminated_at: expect.any(Number), flow_id: null },
    ])
  }
})
