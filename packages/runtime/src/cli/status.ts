import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"

// Execution State section 4: the run status, read the way any process reads it. A thread whose process is gone is settled as lost first. The command prints codes, times, and counts, and no text that a thread holds.
export const statusCommand = Command.make(
  "status",
  {
    thread: Argument.String("thread").pipe(Argument.withDescription("The id of the thread that spindle run printed")),
    db: Flag.String("db").pipe(Flag.withDescription("The SQLite database file that holds the thread")),
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/status-handler.ts")),
      ({ status }) => status(args),
    ),
).pipe(Command.withDescription("Print a thread's run status: idle, running, or failed, with the reason and the time"))

export const recoverCommand = Command.make(
  "recover",
  {
    thread: Argument.String("thread").pipe(Argument.withDescription("The id of the thread to recover")),
    db: Flag.String("db").pipe(Flag.withDescription("The SQLite database file that holds the thread")),
    discardFailed: Flag.String("discard-failed").pipe(
      Flag.withDescription("Remove only the failed queue entry with this sequence number, without settling the run"),
      Flag.optional,
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Recover even when the holder process appears alive"),
    ),
  },
  (args) =>
    Effect.flatMap(
      Effect.promise(() => import("#runtime/cli/status-handler.ts")),
      ({ recover }) => recover(args),
    ),
).pipe(Command.withDescription("Settle a thread whose execution was lost"))
