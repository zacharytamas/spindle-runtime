import { expect } from "@effect/vitest"
import { Effect } from "effect"
import { z } from "zod"
import { project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { appLayer, credential, json, open } from "#runtime/test/server/app.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

export const sendLayer = (setup: Setup, logs: string[] = []) => appLayer(logs, registryOf(project(setup)))

export const sendClient = Effect.gen(function* () {
  const app = yield* open({ prefix: "/api" })
  const { key, headers } = yield* credential
  return {
    ...app,
    headers,
    key,
    post: (body: unknown) => app.call("messages", writeBody("POST", body, headers)),
  }
})

export const receipt = Effect.fn(function* (response: Response) {
  expect(response.status).toBe(202)
  const result = z.object({ status: z.literal("queued"), messageId: z.uuid() }).parse(yield* json(response))
  return result.messageId
})

export const delivered = Effect.fn(function* (thread: string, id: string) {
  const read = Effect.map(storedMessages(thread), ({ messages }) => messages.find((m) => m.id === id))
  yield* until(
    `message ${id} to be persisted`,
    Effect.map(read, (m) => m !== undefined),
  )
  const message = yield* read
  expect.assert(message)
  return message
})
