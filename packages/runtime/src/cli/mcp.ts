import { Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { secondsFlag } from "#runtime/cli/flags.ts"

export const mcpCommand = Command.make(
  "mcp",
  {
    workspace: Flag.String("workspace").pipe(
      Flag.withDescription("Workspace for this server. Defaults to the current directory."),
      Flag.withDefault("."),
    ),
    sessionsDir: Flag.String("sessions-dir").pipe(
      Flag.withDescription("Absolute path to a private directory for interactive conversations."),
      Flag.optional,
    ),
    sessionTtl: secondsFlag("session-ttl").pipe(
      Flag.withDescription("Seconds to retain each interactive question or answer receipt."),
      Flag.optional,
    ),
    timeout: secondsFlag("timeout").pipe(
      Flag.withDescription("Seconds per tool call or discovery request. Defaults to 300."),
      Flag.withDefault(300),
    ),
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/mcp-handler.ts")),
      ({ runMcp }) => runMcp(args),
    ),
).pipe(Command.withDescription("Serve registered agent tools over MCP on standard input and output"))
