import { Clock, Console, Effect, Option, Queue, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Interrupts, invokeInWorker, Terminations } from "#platform"
import { CommandFailed, deliveryFlags, millisOf, note, secondsFlag } from "#runtime/cli/shared.ts"
import { readToolInput } from "#runtime/cli/tool-input.ts"
import { beforeDeadline } from "#runtime/execution/deadline.ts"
import { failure } from "#runtime/invocation/result.ts"

interface InvocationFlags {
  readonly message: readonly string[]
  readonly input: readonly string[]
  readonly workspace: string
}

const dispatch = Effect.fnUntraced(function* (alias: string, deadline: bigint, flags?: InvocationFlags) {
  if (!flags) {
    return yield* invokeInWorker({ kind: "describe", alias }, deadline)
  }
  const { workspace, message, input } = flags
  if (message.length + input.length !== 1) {
    return failure("invalid_input", "Supply exactly one of --message (-m) and --input.")
  }
  if (message[0] !== undefined) {
    if (!message[0].trim()) {
      return failure("invalid_input")
    }
    return yield* invokeInWorker({ kind: "message", alias, workspace, payload: { message: message[0] } }, deadline)
  }
  const read = yield* Effect.result(readToolInput(input[0] ?? ""))
  if (Result.isFailure(read)) {
    return failure("invalid_input", typeof read.failure === "string" ? read.failure : "Cannot read stdin.")
  }
  return yield* invokeInWorker({ kind: "input", alias, workspace, payload: read.success }, deadline)
})

const call = Effect.fnUntraced(function* (alias: string, timeout: number, flags?: InvocationFlags) {
  const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(millisOf(timeout)) * 1_000_000n
  const interrupts = yield* (yield* Interrupts).listen
  const terminations = yield* (yield* Terminations).listen
  const cancel = Effect.raceFirst(Queue.take(interrupts), Queue.take(terminations))
  const work = Effect.map(beforeDeadline(dispatch(alias, deadline, flags), deadline), (result) =>
    Option.isSome(result) ? result.value : failure("timeout"),
  )
  const result = yield* Effect.raceFirst(Effect.as(cancel, failure("cancelled")), work)
  if (Option.isSome(yield* Queue.poll(interrupts)) || Option.isSome(yield* Queue.poll(terminations))) {
    return failure("cancelled")
  }
  return result
})

const common = {
  alias: Argument.String("alias").pipe(Argument.withDescription("A registered agent tool alias")),
  timeout: secondsFlag("timeout").pipe(
    Flag.withDescription("Total seconds for input, worker startup, loading and execution. Defaults to 300."),
    Flag.withDefault(300),
  ),
  json: Flag.Boolean("json").pipe(Flag.withDescription("Print one JSON result"), Flag.withDefault(false)),
}

const run = (alias: string, timeout: number, json: boolean, flags?: InvocationFlags) =>
  Effect.gen(function* () {
    const result = yield* call(alias, timeout, flags)
    if (json) {
      yield* Console.log(JSON.stringify(result))
    } else if ("inputSchema" in result) {
      yield* Console.log(`${result.name} — ${result.description}\n${JSON.stringify(result.inputSchema, null, 2)}`)
    } else if (result.ok) {
      yield* Console.log(result.text)
    } else {
      yield* note(result.message)
    }
    if ("ok" in result && !result.ok) {
      return yield* new CommandFailed()
    }
  }).pipe(Effect.scoped)

export const describeCommand = Command.make("describe", common, ({ alias, timeout, json }) =>
  run(alias, timeout, json),
).pipe(Command.withDescription("Load a registered tool and print its description and public input schema"))

export const invokeCommand = Command.make(
  "invoke",
  {
    ...common,
    message: deliveryFlags.message.pipe(Flag.atLeast(0)),
    input: Flag.String("input").pipe(
      Flag.withDescription("A JSON object, or - to read one from stdin. Use instead of --message."),
      Flag.atLeast(0),
    ),
    workspace: Flag.String("workspace").pipe(
      Flag.withDescription("Workspace directory. Defaults to the current directory."),
      Flag.withDefault("."),
    ),
  },
  ({ alias, json, timeout, ...flags }) => run(alias, timeout, json, flags),
).pipe(Command.withDescription("Run a registered agent tool once with either --message or --input"))
