import { Effect, Queue } from "effect"
import { Command, Flag } from "effect/cli"
import { Interrupts, serveMcp, Terminations } from "#platform"
import { commandErrors, millisOf, packageVersion, secondsFlag } from "#runtime/cli/shared.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { loadOperatorConfig } from "#runtime/operator/config.ts"

export const mcpCommand = Command.make(
  "mcp",
  {
    workspace: Flag.String("workspace").pipe(
      Flag.withDescription("Workspace for this server. Defaults to the current directory."),
      Flag.withDefault("."),
    ),
    timeout: secondsFlag("timeout").pipe(
      Flag.withDescription("Seconds per tool call or discovery request. Defaults to 300."),
      Flag.withDefault(300),
    ),
  },
  ({ workspace, timeout }) =>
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
    }).pipe(Effect.scoped, commandErrors()),
).pipe(Command.withDescription("Serve registered agent tools over MCP on standard input and output"))
