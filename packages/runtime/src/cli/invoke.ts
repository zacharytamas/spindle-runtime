import { Clock, Console, Effect, Option, Queue } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Interrupts, invokeInWorker, Terminations } from "#platform"
import { CommandFailed, deliveryFlags, millisOf, note, secondsFlag } from "#runtime/cli/shared.ts"
import { failure } from "#runtime/invocation/result.ts"

const call = Effect.fnUntraced(function* (request: Parameters<typeof invokeInWorker>[0], timeout: number) {
  if (!request.message.trim()) {
    return failure("invalid_input")
  }
  const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(millisOf(timeout)) * 1_000_000n
  const interrupts = yield* (yield* Interrupts).listen
  const terminations = yield* (yield* Terminations).listen
  const cancel = Effect.raceFirst(Queue.take(interrupts), Queue.take(terminations))
  const result = yield* Effect.raceFirst(Effect.as(cancel, failure("cancelled")), invokeInWorker(request, deadline))
  if (Option.isSome(yield* Queue.poll(interrupts)) || Option.isSome(yield* Queue.poll(terminations))) {
    return failure("cancelled")
  }
  return result
})

export const invokeCommand = Command.make(
  "invoke",
  {
    alias: Argument.String("alias").pipe(Argument.withDescription("A registered agent tool alias")),
    message: deliveryFlags.message.pipe(Flag.withDefault("")),
    workspace: Flag.String("workspace").pipe(
      Flag.withDescription("Workspace directory. Defaults to the current directory."),
      Flag.withDefault("."),
    ),
    timeout: secondsFlag("timeout").pipe(
      Flag.withDescription("Total seconds for worker startup, loading and execution. Defaults to 300."),
      Flag.withDefault(300),
    ),
    json: Flag.Boolean("json").pipe(Flag.withDescription("Print one JSON result"), Flag.withDefault(false)),
  },
  ({ json, timeout, ...request }) =>
    Effect.gen(function* () {
      const result = yield* call(request, timeout)
      if (json) {
        yield* Console.log(JSON.stringify(result))
      } else if (result.ok) {
        yield* Console.log(result.text)
      } else {
        yield* note(result.message)
      }
      if (!result.ok) {
        return yield* new CommandFailed()
      }
    }).pipe(Effect.scoped),
).pipe(Command.withDescription("Run a registered agent tool once and print its answer"))
