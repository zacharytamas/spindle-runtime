import { Effect, FileSystem, Option, Path, Queue } from "effect"
import { Interrupts, serveMcp, Terminations } from "#platform"
import { commandErrors, millisOf, packageVersion } from "#runtime/cli/flags.ts"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { checkSessionDirectory } from "#runtime/invocation/session-store.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { loadOperatorConfig } from "#runtime/operator/config.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { nowMicros } from "#runtime/store/database.ts"
import { fileKey } from "#runtime/store/sealed.ts"
import { someIndex } from "#runtime/untrusted.ts"

export interface SessionFlags {
  readonly sessionsDir: Option.Option<string>
  readonly sessionTtl: Option.Option<number>
}

interface McpArgs extends SessionFlags {
  readonly workspace: string
  readonly timeout: number
}

export const sessionOptions = Effect.fnUntraced(function* (
  tools: ReadonlyMap<string, ToolRegistration>,
  { sessionsDir, sessionTtl }: SessionFlags,
) {
  if (!someIndex([...tools.values()], (tool) => tool.completion === "interactive")) {
    return undefined
  }
  const path = yield* Path.Path
  if (Option.isNone(sessionsDir) || !path.isAbsolute(sessionsDir.value)) {
    return yield* Effect.fail("Interactive tools need --sessions-dir with an absolute path to a private directory.")
  }
  if (Option.isNone(sessionTtl)) {
    return yield* Effect.fail("Interactive tools need --session-ttl in seconds.")
  }
  const ttlSeconds = sessionTtl.value
  if (!Number.isSafeInteger((yield* nowMicros) + millisOf(ttlSeconds) * 1000)) {
    return yield* Effect.fail("--session-ttl is too large to store the expiry time in microseconds.")
  }
  const requested = path.resolve(sessionsDir.value)
  yield* checkSessionDirectory(requested)
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs
    .realPath(requested)
    .pipe(Effect.mapError(() => "Cannot resolve --sessions-dir. Use a private directory with mode 0700."))
  yield* fileKey((yield* takeSnapshot([])).settings)
  return { directory, ttlSeconds }
})

export const runMcp = (args: McpArgs) =>
  Effect.gen(function* () {
    const interrupts = yield* (yield* Interrupts).listen
    const terminations = yield* (yield* Terminations).listen
    const config = yield* loadOperatorConfig
    const sessions = yield* sessionOptions(config.tools, args)
    const server = serveMcp({
      ...config,
      ...(sessions && { sessions }),
      workspace: yield* resolveWorkspace(args.workspace),
      timeoutMs: millisOf(args.timeout),
      version: yield* packageVersion,
    })
    yield* Effect.raceFirst(server, Effect.raceFirst(Queue.take(interrupts), Queue.take(terminations)))
  }).pipe(Effect.scoped, commandErrors())
