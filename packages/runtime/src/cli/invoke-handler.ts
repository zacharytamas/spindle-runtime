import { Console, Effect, Option, Queue, Result } from "effect"
import { describeInWorker, loadInteractiveTools, Interrupts, invokeInWorker, Terminations } from "#platform"
import { CommandFailed, fail, millisOf, note } from "#runtime/cli/flags.ts"
import { sessionOptions } from "#runtime/cli/mcp-handler.ts"
import type { SessionFlags } from "#runtime/cli/mcp-handler.ts"
import { readToolInput } from "#runtime/cli/tool-input.ts"
import { withinMillis } from "#runtime/execution/deadline.ts"
import { answerName } from "#runtime/invocation/interactive-result.ts"
import { failure, invalidConfig } from "#runtime/invocation/result.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { loadOperatorConfig } from "#runtime/operator/config.ts"

export interface InvocationFlags extends SessionFlags {
  readonly message: readonly string[]
  readonly input: readonly string[]
  readonly workspace: string
  readonly jsonl: boolean
  readonly progressInterval: Option.Option<number>
}

type Progress = (line: string) => void

const unknownTool = "Unknown agent tool. Run spindle tools list to see registered aliases."

const taskInput = Effect.fnUntraced(function* ({ message, input }: InvocationFlags, literal: boolean) {
  if (message.length + input.length !== 1) {
    return yield* Effect.fail("Supply exactly one of --message (-m) and --input.")
  }
  const [text] = message
  if (text === undefined) {
    return yield* readToolInput(input[0] ?? "").pipe(
      Effect.mapError((error) => (typeof error === "string" ? error : "Cannot read stdin.")),
    )
  }
  if (!text.trim()) {
    return yield* Effect.fail(undefined)
  }
  if (!literal) {
    return yield* Effect.fail("Use --input with a JSON object for a structured tool.")
  }
  return { message: text }
})

const dispatch = Effect.fnUntraced(function* (
  alias: string,
  deadline: bigint,
  flags?: InvocationFlags,
  onProgress?: Progress,
) {
  const { tools, routes } = yield* loadOperatorConfig
  const tool = tools.get(alias)
  if (!flags) {
    return tool ? yield* describeInWorker({ alias, tool }, deadline) : yield* Effect.fail(unknownTool)
  }
  const conversing = tool ? tool.completion === "interactive" : alias === answerName
  const sessions = conversing ? yield* sessionOptions(tools, flags) : undefined
  if (!tool && !sessions) {
    return yield* Effect.fail(unknownTool)
  }
  const payload = yield* Effect.result(taskInput(flags, tool?.input === "message"))
  if (Result.isFailure(payload)) {
    return failure("invalid_input", payload.failure)
  }
  const workspace = yield* resolveWorkspace(flags.workspace)
  const routeEntries = [...routes]
  if (tool && !conversing) {
    return yield* invokeInWorker(
      { alias, tool, workspace, payload: payload.success, routes: routeEntries },
      deadline,
      onProgress,
    )
  }
  const interactive = yield* loadInteractiveTools(tools, sessions, workspace, routeEntries)
  return interactive
    ? yield* interactive.call(alias, payload.success, deadline, onProgress)
    : yield* Effect.fail(unknownTool)
})

const call = Effect.fnUntraced(function* (
  alias: string,
  timeout: number,
  flags?: InvocationFlags,
  onProgress?: Progress,
) {
  const interrupts = yield* (yield* Interrupts).listen
  const terminations = yield* (yield* Terminations).listen
  const cancel = Effect.raceFirst(Queue.take(interrupts), Queue.take(terminations))
  const work = withinMillis(millisOf(timeout), (deadline) =>
    dispatch(alias, deadline, flags, onProgress).pipe(Effect.catch((error) => Effect.succeed(invalidConfig(error)))),
  ).pipe(Effect.map((result) => (Option.isSome(result) ? result.value : failure("timeout"))))
  const result = yield* Effect.raceFirst(Effect.as(cancel, failure("cancelled")), work)
  if (Option.isSome(yield* Queue.poll(interrupts)) || Option.isSome(yield* Queue.poll(terminations))) {
    return failure("cancelled")
  }
  return result
})

// Prints progress as it arrives, or at most one line per interval so that a host which wakes for each line stays cheap.
const streamed = Effect.fnUntraced(function* (alias: string, timeout: number, flags: InvocationFlags) {
  const console = yield* Console.Console
  const print = (message: string) => console.log(JSON.stringify({ type: "progress", message }))
  if (Option.isNone(flags.progressInterval)) {
    return yield* call(alias, timeout, flags, print)
  }
  const interval = millisOf(flags.progressInterval.value)
  const newest = yield* Queue.sliding<string>(1)
  yield* Queue.take(newest).pipe(
    Effect.map(print),
    Effect.andThen(Effect.sleep(interval)),
    Effect.forever,
    Effect.forkScoped,
  )
  return yield* call(alias, timeout, flags, (message) => Queue.offerUnsafe(newest, message))
}, Effect.scoped)

export const runInvocation = (alias: string, timeout: number, json: boolean, flags?: InvocationFlags) =>
  Effect.gen(function* () {
    if (json && flags?.jsonl) {
      return yield* fail("Use either --json or --jsonl.")
    }
    const result = yield* flags?.jsonl ? streamed(alias, timeout, flags) : call(alias, timeout, flags)
    if (flags?.jsonl) {
      yield* Console.log(JSON.stringify({ type: "result", ...result }))
    } else if (json) {
      yield* Console.log(JSON.stringify(result))
    } else if ("inputSchema" in result) {
      yield* Console.log(`${result.name} — ${result.description}\n${JSON.stringify(result.inputSchema, null, 2)}`)
    } else if (result.ok) {
      yield* Console.log("response" in result ? JSON.stringify(result.response, null, 2) : result.text)
    } else {
      yield* note(result.message)
    }
    if ("ok" in result && !result.ok) {
      return yield* new CommandFailed()
    }
  }).pipe(Effect.scoped)
