import { Console, Effect, Option, Queue, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { describeInWorker, Interrupts, invokeInWorker, Terminations } from "#platform"
import { CommandFailed, deliveryFlags, millisOf, note, secondsFlag } from "#runtime/cli/shared.ts"
import { readToolInput } from "#runtime/cli/tool-input.ts"
import { withinMillis } from "#runtime/execution/deadline.ts"
import { failure, invalidConfig } from "#runtime/invocation/result.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { loadOperatorConfig } from "#runtime/operator/config.ts"

interface InvocationFlags {
  readonly message: readonly string[]
  readonly input: readonly string[]
  readonly workspace: string
}

const registration = Effect.fnUntraced(function* (alias: string) {
  const { tools, routes } = yield* loadOperatorConfig
  const tool = tools.get(alias)
  if (!tool) {
    return yield* Effect.fail("Unknown agent tool. Run spindle tools list to see registered aliases.")
  }
  return { tool, routes }
})

const dispatch = Effect.fnUntraced(function* (alias: string, deadline: bigint, flags?: InvocationFlags) {
  if (!flags) {
    const { tool } = yield* registration(alias)
    return yield* describeInWorker({ alias, tool }, deadline)
  }
  const { message, input } = flags
  if (message.length + input.length !== 1) {
    return failure("invalid_input", "Supply exactly one of --message (-m) and --input.")
  }
  const [text] = message
  if (text !== undefined && !text.trim()) {
    return failure("invalid_input")
  }
  const payload = yield* Effect.result(
    text === undefined ? readToolInput(input[0] ?? "") : Effect.succeed({ message: text }),
  )
  if (Result.isFailure(payload)) {
    return failure("invalid_input", typeof payload.failure === "string" ? payload.failure : "Cannot read stdin.")
  }
  const { tool, routes } = yield* registration(alias)
  if (text !== undefined && tool.input === "structured") {
    return failure("invalid_input", "Use --input with a JSON object for a structured tool.")
  }
  const workspace = yield* resolveWorkspace(flags.workspace)
  return yield* invokeInWorker({ alias, tool, workspace, payload: payload.success, routes: [...routes] }, deadline)
})

const call = Effect.fnUntraced(function* (alias: string, timeout: number, flags?: InvocationFlags) {
  const interrupts = yield* (yield* Interrupts).listen
  const terminations = yield* (yield* Terminations).listen
  const cancel = Effect.raceFirst(Queue.take(interrupts), Queue.take(terminations))
  const work = withinMillis(millisOf(timeout), (deadline) =>
    dispatch(alias, deadline, flags).pipe(Effect.catch((error) => Effect.succeed(invalidConfig(error)))),
  ).pipe(Effect.map((result) => (Option.isSome(result) ? result.value : failure("timeout"))))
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
