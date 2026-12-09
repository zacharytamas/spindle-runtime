import { expect } from "@effect/vitest"
import { Context, Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { openKeyedDatabase } from "#runtime/cli/shared.ts"
import { addKey } from "#runtime/store/keys.ts"
import type { KeyScope } from "#runtime/store/keys.ts"
import { setupWithPrefix } from "#runtime/test/cli/processes.ts"
import { json } from "#runtime/test/server/app.ts"
import { listen } from "#runtime/test/server/live.ts"
import type { Peer } from "#runtime/test/server/socket.ts"
import { bearer, frame, head, path, prefix, refused } from "#runtime/test/server/stream-fixtures.ts"
import { suiteSettings } from "#runtime/test/store/env-rows.ts"

export const purgeServer = Effect.fn(function* () {
  const files = yield* setupWithPrefix("spindle-purge-")
  const { url, cli } = yield* listen(files, ["--prefix", prefix])
  const stores = yield* Layer.build(openKeyedDatabase(files.db, suiteSettings))
  const sql = Context.get(stores, SqlClient)
  const issue = Effect.fn(function* (name: string, scope: KeyScope) {
    const key = yield* addKey(sql, name, scope)
    expect.assert(key)
    return key
  })
  const owner = yield* issue("owner", "owner")
  const admin = yield* issue("admin", "admin")
  const request = (target: string, method = "GET", key: string | null = owner, value?: object) =>
    Effect.promise((signal) =>
      fetch(`${url}${prefix}/${target}`, {
        method,
        signal,
        headers: { ...(key && bearer(key)), ...(value && { "content-type": "application/json" }) },
        ...(value && { body: JSON.stringify(value) }),
      }),
    )
  const remove = (id: string, key = owner) => request(`threads/${id}`, "DELETE", key)
  return { files, cli, stores, sql, owner, admin, request, remove, issue, port: Number(new URL(url).port) }
})
export type PurgeServer = Effect.Success<ReturnType<typeof purgeServer>>

export const tree = Effect.fn(function* ({ sql }: PurgeServer) {
  yield* sql`INSERT INTO threads(id,agent_id,arguments,created_at,parent_id,owner,initialized_at)
    VALUES ('P','assistant','{}',1,NULL,'key:owner',1), ('C','assistant','{}',2,'P',NULL,2),
           ('G','assistant','{}',3,'C',NULL,3)`
  for (const child of ["C", "G"]) {
    yield* sql`INSERT INTO subagents(reference,side,relationship,agent,description,blocking,thread_name,parent_communication)
      VALUES (${child},'a','worker','assistant','worker',1,'worker','explicit')`
  }
})

export const responseBody = Effect.fn(function* (response: Response, status: number) {
  const value: unknown = yield* json(response)
  expect(response.status, `${response.url} answered ${JSON.stringify(value)}`).toBe(status)
  return value
})

export const deleted = Effect.fn(function* (response: Response, ids: readonly string[]) {
  const result = z
    .object({
      success: z.literal(true),
      threadId: z.string(),
      deletedThreadIds: z.array(z.string()),
      deletedCount: z.number(),
    })
    .parse(yield* responseBody(response, 200))
  expect(result.deletedThreadIds.toSorted()).toEqual(ids.toSorted())
  expect(result.deletedCount).toBe(ids.length)
  expect(result.deletedThreadIds).toContain(result.threadId)
})

export const gone = Effect.fn(function* (s: PurgeServer, id: string) {
  for (const [method, suffix, value] of [
    ["GET", ""],
    ["PATCH", "", { tags: ["late"] }],
    ["DELETE", ""],
    ["GET", "/messages"],
    ["POST", "/messages", { role: "user", content: "late" }],
    ["DELETE", "/messages/record"],
    ["GET", "/fs/note"],
    ["POST", "/stop"],
    ["GET", "/stream"],
    ["GET", "/public"],
    ["GET", "/variables/request"],
    ["POST", "/variables/request", {}],
  ] as const) {
    const r = yield* s.request(`threads/${id}${suffix}`, method, s.owner, value)
    expect(yield* responseBody(r, 404), `${method} ${suffix}`).toMatchObject({ error: { code: "thread_not_found" } })
  }
  yield* refused(s.port, head(path(id), s.owner), 404)
})

// A peer can receive earlier updates before the close. Acknowledge it so DELETE can finish.
const answerClose = Effect.fn(function* (peer: Peer) {
  let event = yield* peer.next()
  while (event.op === "frame" && event.opcode === 1) {
    event = yield* peer.next()
  }
  expect(event).toMatchObject({ op: "frame", opcode: 8, code: 1000 })
  yield* peer.write(frame(8, String.fromCodePoint(3, 232)))
  expect(yield* peer.next()).toMatchObject({ op: "closed" })
})

export const deleteWithStreams = Effect.fn(function* (
  s: PurgeServer,
  ids: readonly [string, ...string[]],
  peers: readonly Peer[],
  key: string,
) {
  const closing = yield* Effect.forkScoped(Effect.forEach(peers, answerClose, { concurrency: "unbounded" }))
  yield* deleted(yield* s.remove(ids[0], key), ids)
  yield* Fiber.join(closing)
})

export const seedNote = Effect.fn(function* ({ sql }: PurgeServer, thread: string) {
  yield* sql`INSERT INTO file_chunks(content_id,idx,data) VALUES ('note-bytes',0,x'6E6F7465')`
  yield* sql`INSERT INTO files(thread_id,path,parent,name,is_directory,mime_type,size,content_id,metadata,created_at,updated_at)
    VALUES (${thread},'/note','/','note',0,'text/plain',4,'note-bytes','{}',1,1)`
})
