import { Console, Effect, FileSystem, Stdio } from "effect"
import { PlatformLive, runMain } from "#platform"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { openSessionStore } from "#runtime/invocation/session-store.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

export interface PeerRequest {
  readonly tools: readonly (readonly [string, ToolRegistration])[]
  readonly workspace: string
  readonly directory: string
  readonly token: string
  readonly thread: string
  readonly other: string
}

Effect.gen(function* () {
  const [file = ""] = yield* (yield* Stdio.Stdio).args
  const request: PeerRequest = JSON.parse(yield* (yield* FileSystem.FileSystem).readFileString(file))
  const host = {
    tools: new Map(request.tools),
    workspace: yield* resolveWorkspace(request.workspace),
    directory: request.directory,
    settings: (yield* takeSnapshot([])).settings,
  }
  const session = yield* openSessionStore(host, request.token)
  const result = yield* Effect.gen(function* () {
    const other = yield* Effect.flip((yield* ThreadStore).getThread(request.other))
    const { messages } = yield* storedMessages(request.thread)
    return { alias: session.alias, round: session.round, other: other._tag, messages: messages.map((m) => m.content) }
  }).pipe(Effect.provide(session.stores))
  yield* Console.log(JSON.stringify(result))
}).pipe(Effect.scoped, Effect.provide(PlatformLive), runMain)
