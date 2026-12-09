import { Effect } from "effect"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import type { NewMessage } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { credential, open } from "#runtime/test/server/app.ts"
import type { Options } from "#runtime/test/server/app.ts"

export const client = Effect.fn(function* (options: Options = {}) {
  const app = yield* open({ prefix: "/api", ...options })
  const { headers } = yield* credential
  return {
    id: app.id,
    request: (path: string, method = "GET") => app.call(path, { headers, method }),
    raw: (path: string, method = "GET") => app.raw(path, { headers, method }),
  }
})

export const insert = (threadId: string, id: string, created_at = 1, draft: Partial<NewMessage> = {}) =>
  MessageStore.use((store) =>
    store.insertMessage(threadId, { role: "user", content: id, id, created_at, ...draft }, external),
  )

export const terminate = (id: string) => RunStore.use((store) => store.terminate(id, external))

export const classify = Effect.fn(function* (id: string, value: string) {
  const state = yield* stateAtRest(id)
  yield* Effect.promise(() => state.setEnv("PRIVATE_VALUE", value, { type: "secret" }))
})

export const writeFile = Effect.fn(function* (id: string, path: string, data: ArrayBuffer | string, mime: string) {
  const state = yield* stateAtRest(id)
  return yield* Effect.promise(() => state.writeFile(path, data, mime))
})
