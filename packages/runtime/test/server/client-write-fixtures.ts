import { expect } from "@effect/vitest"
import { Effect } from "effect"
import { z } from "zod"
import { credential, json, open } from "#runtime/test/server/app.ts"
import type { Options } from "#runtime/test/server/app.ts"

export const writeBody = (method: "POST" | "PATCH", body: unknown, headers: Record<string, string> = {}) => ({
  method,
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify(body),
})

export const creatingWith = (options: Options = {}) =>
  Effect.gen(function* () {
    const prefix = "/service/v1"
    const { handle } = yield* open({ ...options, prefix })
    const { key, headers } = yield* credential
    const request = (path: string, init?: RequestInit) =>
      Effect.promise(() => handle(new Request(`http://test${prefix}/${path}`, init)))
    const post = (body: unknown) => request("threads", writeBody("POST", body, headers))
    const create = Effect.fn(function* (agent_id: string, fields: Record<string, unknown> = {}) {
      const response = yield* post({ ...fields, agent_id })
      expect(response.status, `create ${agent_id}`).toBe(200)
      const result = z
        .strictObject({ threadId: z.string().min(1), agent_id: z.literal(agent_id) })
        .parse(yield* json(response))
      return result.threadId
    })
    return { key, headers, request, post, create }
  })

export const creationClient = creatingWith()

export const invalidTags = [
  ["non-array", "tag"],
  ["non-string element", ["tag", 3]],
  ["101 tags", Array.from({ length: 101 }, (_, index) => `tag-${index}`)],
  ["257 code points", ["🐟".repeat(257)]],
] as const
export const limitTags = [...Array.from({ length: 99 }, (_, index) => `tag-${index}`), "🐟".repeat(256)]
