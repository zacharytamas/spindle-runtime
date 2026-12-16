import { Effect, Queue } from "effect"
import { Interrupts, serveMcp, Terminations } from "#platform"
import { commandErrors, millisOf, packageVersion } from "#runtime/cli/flags.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { loadOperatorConfig } from "#runtime/operator/config.ts"

export const runMcp = ({ workspace, timeout }: { readonly workspace: string; readonly timeout: number }) =>
  Effect.gen(function* () {
    const interrupts = yield* (yield* Interrupts).listen
    const terminations = yield* (yield* Terminations).listen
    const config = yield* loadOperatorConfig
    const server = serveMcp({
      ...config,
      workspace: yield* resolveWorkspace(workspace),
      timeoutMs: millisOf(timeout),
      version: yield* packageVersion,
    })
    yield* Effect.raceFirst(server, Effect.raceFirst(Queue.take(interrupts), Queue.take(terminations)))
  }).pipe(Effect.scoped, commandErrors())
