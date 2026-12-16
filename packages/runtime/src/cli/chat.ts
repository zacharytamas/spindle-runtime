import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { deliveryFlags } from "#runtime/cli/flags.ts"

export const chatCommand = Command.make(
  "chat",
  {
    agent: Argument.String("agent"),
    dir: Flag.String("dir").pipe(Flag.optional),
    db: Flag.String("db").pipe(Flag.optional),
    thread: Flag.String("thread").pipe(Flag.optional),
    script: deliveryFlags.script,
    toolTimeout: deliveryFlags.toolTimeout,
    loadTimeout: deliveryFlags.loadTimeout,
    fullResults: Flag.Boolean("full-results").pipe(
      Flag.withDescription("Show successful tool results beyond 200 characters"),
      Flag.withDefault(false),
    ),
    trace: deliveryFlags.trace,
    dumpRequests: deliveryFlags.dumpRequests,
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/chat-handler.ts")),
      ({ chat }) => chat(args),
    ),
).pipe(
  Command.withDescription(
    "Chat with an agent on one thread until end of input or Ctrl-C. The terminal limits typed or pasted lines (1,024 bytes or more never arrive on macOS), so pipe longer input into chat or use spindle send.",
  ),
)
