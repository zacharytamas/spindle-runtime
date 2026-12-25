import { Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { secondsFlag, sessionFlags } from "#runtime/cli/flags.ts"

export const mcpCommand = Command.make(
  "mcp",
  {
    workspace: Flag.String("workspace").pipe(
      Flag.withDescription("Workspace for this server. Defaults to the current directory."),
      Flag.withDefault("."),
    ),
    ...sessionFlags,
    timeout: secondsFlag("timeout").pipe(
      Flag.withDescription("Seconds per tool call or discovery request. Defaults to 900."),
      Flag.withDefault(900),
    ),
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/mcp-handler.ts")),
      ({ runMcp }) => runMcp(args),
    ),
).pipe(Command.withDescription("Serve registered agent tools over MCP on standard input and output"))
