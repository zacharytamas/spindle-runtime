import { ConfigProvider, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive } from "#platform"
import { commandEnvironment, takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { nowMicros, queueHead } from "#runtime/store/database.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external, ThreadTerminated, tookThread } from "#runtime/store/model.ts"
import type { Claim, NewMessage, Queued, QueueEntry } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { decodeQueued } from "#runtime/store/schema.ts"
import { databaseKey } from "#runtime/store/sealed.ts"
import { sealedLayer } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Design note rule 33: the stores of filename with the key the process environment names, read as a command reads it at
// startup, so a test and the probes and commands it starts on one file share the suite's key (vitest.config.ts). A test's
// own configuration provider plays the definitions' configuration and does not hold the key. The command's provider keeps
// an empty key setting, so a probe refuses what the CLI refuses.
// shortcut: callers build SqliteLive before this layer reads the key, so a refused probe leaves an empty database file
// where the CLI leaves none; move the SQLite layer in here when the probe connections are consolidated (review finding 3).
export const settingsStores = (filename: string) =>
  Layer.unwrap(
    Effect.gen(function* settingsStores() {
      const { settings } = yield* takeSnapshot([]).pipe(Effect.provide(ConfigProvider.layer(commandEnvironment)))
      return sealedLayer(yield* databaseKey(filename, settings))
    })
  ).pipe(Layer.provide(PlatformLive))

export const admitEntry = (threadId: string, entry: QueueEntry, claim: Claim) =>
  RunStore.use((store) => store.admit(threadId, entry, claim, external))
export const peekQueued = (threadId: string) =>
  SqlClient.use((sql) => Effect.map(queueHead(sql, threadId), ([row]) => row && decodeQueued(row)))
export const drainEntries = (threadId: string, flowId: string) =>
  Effect.gen(function* drainEntries() {
    const messages = yield* MessageStore
    const delivered: Exclude<Queued, { kind: "agent" }>[] = []
    while (true) {
      const entry = yield* peekQueued(threadId)
      if (!entry || entry.kind === "agent") {
        return delivered
      }
      const message =
        entry.kind === "tool"
          ? { role: "assistant" as const, content: JSON.stringify({ toolName: entry.toolName, args: entry.args }) }
          : entry.message
      yield* messages.insertMessage(
        threadId,
        { role: message.role, content: message.content, id: crypto.randomUUID(), created_at: entry.queuedAt },
        { kind: "flow", flowId },
        { dequeue: entry.seq }
      )
      delivered.push(entry)
    }
  })

// A legacy row keeps its references as given, as history stored before the store checked them (rule 25).
export const appendMessages = (threadId: string, drafts: readonly NewMessage[], legacy = false) =>
  ThreadStore.use((threads) =>
    threads.transaction(
      Effect.gen(function* appendMessages() {
        const messages = yield* MessageStore
        const thread = yield* threads.getThread(threadId)
        if (thread.terminated !== null) {
          return yield* new ThreadTerminated({ threadId, terminated: thread.terminated })
        }
        const created_at = yield* nowMicros
        const rows = []
        for (const draft of drafts) {
          const inserted = yield* messages.insertMessage(
            threadId,
            { ...draft, id: crypto.randomUUID(), created_at },
            external,
            legacy ? { stored: draft.attachments ?? [] } : {}
          )
          rows.push(inserted.message)
        }
        return rows
      })
    )
  )
export const startRun = (threadId: string, claim: Claim) =>
  Effect.gen(function* startRun() {
    const store = yield* RunStore
    if (!tookThread(yield* store.claim(threadId, claim))) {
      yield* store.admit(threadId, { kind: "message", message: { role: "user", content: "trigger" } }, claim, external)
    }
    return (yield* ThreadStore.use((threads) => threads.getThread(threadId))).status
  })
export const settleRun = (threadId: string, claim: Claim, outcome: { state: "idle" | "failed"; reason: string }) =>
  Effect.gen(function* settleRun() {
    const store = yield* RunStore
    yield* store.settle(threadId, claim, outcome, { continueIfQueued: false, closing: "" })
    return (yield* ThreadStore.use((threads) => threads.getThread(threadId))).status
  })
