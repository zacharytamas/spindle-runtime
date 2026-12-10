import type { Message } from "@standardagents/spec"
import { Console, Duration, Effect, Option, Queue } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Interrupts, openChatTerminal } from "#platform"
import { humanAnswers } from "#runtime/cli/human-answer.ts"
import {
  deliveryFlags,
  fail,
  firstStop,
  holdNote,
  millisOf,
  note,
  plural,
  printsEvent,
  requestProviderOptions,
  requestText,
  toolCallLine,
  withOutput,
  withProject,
} from "#runtime/cli/shared.ts"
import { toolCallsOf } from "#runtime/execution/assemble.ts"
import { localWaits } from "#runtime/execution/blocking.ts"
import { HookTimeout } from "#runtime/execution/hooks.ts"
import type { ExecutionEvent } from "#runtime/execution/step.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import type { Delivery } from "#runtime/execution/ThreadSupervisor.ts"
import { formatTraceEntry } from "#runtime/execution/trace.ts"
import { createThread } from "#runtime/execution/trigger.ts"

const stillQueued = "Your message is still queued and the next run of this thread will deliver it."

const printer =
  (
    modelRole: Message["role"],
    options: { readonly trace: boolean; readonly dumpRequests: boolean },
    printMessage: typeof note,
    clean: (text: string) => string,
  ) =>
  (event: ExecutionEvent): Effect.Effect<void> => {
    const print = (line: string) => Console.log(line)
    if (event.type === "trace") {
      return options.trace ? print(formatTraceEntry(event.entry)) : Effect.void
    }
    if (event.type === "request") {
      if (!options.dumpRequests) {
        return Effect.void
      }
      return print(requestText(event.request))
    }
    const { message } = event
    if (!printsEvent(event, modelRole)) {
      return Effect.void
    }
    if (message.role === "tool") {
      return printMessage(
        `[tool result] ${clean(String(message.name))} ${message.tool_status}: ${message.content ?? ""}`,
      )
    }
    return Effect.gen(function* () {
      if (message.content !== null && message.content !== "") {
        yield* printMessage(message.content)
      }
      for (const call of toolCallsOf(message)) {
        yield* printMessage(toolCallLine(call, clean))
      }
    })
  }

const reportDelivery = (delivery: Delivery, threadId: string, identify: typeof note, clean: (text: string) => string) =>
  Effect.gen(function* () {
    if (delivery.failedDelivery) {
      yield* identify(`Your message failed delivery on thread ${threadId}.`)
    }
    const { outcome } = delivery
    const queuedNote = delivery.stillQueued ? `. ${stillQueued}` : ""
    if (outcome !== undefined) {
      if (outcome.reason === "execution_lost") {
        return yield* fail(
          `lost thread ${threadId}: another process recovered it by force, so this process stopped working on it${queuedNote}`,
          identify,
        )
      }
      yield* identify(
        `${outcome.status} (${clean(outcome.reason)}) after ${plural(outcome.steps, "step")}, thread ${threadId}`,
      )
      if (delivery.stillQueued) {
        yield* note(stillQueued)
      }
      if (outcome.status === "failed") {
        return yield* fail(outcome.error?.message ?? outcome.reason)
      }
      return
    }
    const { status } = delivery
    yield* identify(`${status.state} (${clean(status.reason ?? "none")}), thread ${threadId}`)
    if (status.state === "failed") {
      return yield* fail(`the run of thread ${threadId} ended ${clean(status.reason ?? "none")}${queuedNote}`, identify)
    }
    if (delivery.stillQueued) {
      yield* note(stillQueued)
    }
  })

interface DeliveryArgs {
  readonly message: string
  readonly dir: string
  readonly script: Option.Option<string>
  readonly trace: boolean
  readonly dumpRequests: boolean
  readonly db: string
  readonly loadTimeout: number
  readonly toolTimeout: readonly string[]
  readonly hookTimeout: Option.Option<number>
  readonly providerOptions: Option.Option<string>
  readonly providerOption: readonly string[]
}

type Target = { readonly agent: string } | { readonly thread: string }
type Output = Parameters<Parameters<typeof withOutput>[0]>[0]
type Settle = Effect.Success<ReturnType<typeof humanAnswers>>["settle"]

// The thread is created or named, the message is sent, and the subtree's quiet wait and its human asks follow.
const deliverTo = (
  args: DeliveryArgs,
  target: Target,
  { secrets, clean, identify }: Output,
  filename: string,
  settle: Settle,
  address: (threadId: string) => void,
) =>
  Effect.gen(function* () {
    const reportId = (id: string) => (filename === ":memory:" ? Effect.void : identify(`thread ${id}`))
    const supervisor = yield* ThreadSupervisor
    let named = "thread" in target ? target.thread : undefined
    let stopped = false
    const providerOptions = yield* requestProviderOptions(args.providerOptions, args.providerOption)
    const send = (threadId: string) =>
      supervisor.send(threadId, args.message, {
        ...(providerOptions && { providerOptions }),
        onWaiting: (holder) =>
          holder.kind === "remote"
            ? identify(`thread ${threadId} is running in process ${holder.pid}, so the message waits in its queue`)
            : Effect.void,
        interruptedWhileQueued: note(stillQueued),
      })

    // One listener and one press count span the creation, the delivery and the quiet wait, so a press after the
    // addressed thread settles counts after the presses before it. Fix round 1, finding 9: a creation hook can wait on
    // a child, so the listener is there before it. A stop while the thread is created sends nothing after it.
    const delivered = Effect.gen(function* () {
      const threadId = "agent" in target ? (yield* createThread(target.agent, secrets, reportId)).id : target.thread
      named = threadId
      address(threadId)
      if ("thread" in target) {
        yield* reportId(threadId)
      }
      const reported = stopped
        ? yield* Effect.exit(
            identify(`the message was not sent, because Ctrl-C stopped thread ${threadId} as it was created`),
          )
        : yield* Effect.exit(reportDelivery(yield* send(threadId), threadId, identify, clean))
      yield* settle(threadId)
      return reported
    })
    const label = () => (named === undefined ? "the new thread" : `thread ${named}`)
    const onStop = () => {
      stopped = true
    }
    return yield* yield* Effect.raceFirst(answerInterrupts(supervisor, label, identify, onStop), delivered)
  })

export const deliver = (args: DeliveryArgs, target: Target) =>
  withOutput((output) => {
    // Server rule 23: the hold note is this process's, so it covers every run it claims in the tree it addressed.
    let addressed: string | undefined
    const onHold = (operation: string) =>
      addressed === undefined
        ? Effect.void
        : output.identify(holdNote(addressed, operation, output.clean, "abort and exit"))
    const run = withProject(
      args.dir,
      args.db,
      target,
      args.script,
      args.toolTimeout,
      args.loadTimeout,
      output.secrets,
      (_, filename) =>
        Effect.gen(function* () {
          // Ownership decision 5 and review R1: the human ask runs from before the thread exists, because a creation
          // hook can wait on a child that awaits a human.
          const human = yield* humanAnswers(filename, output.identify, yield* openChatTerminal)
          const address = (threadId: string) => {
            addressed = threadId
          }
          return yield* Effect.raceFirst(
            human.holding,
            deliverTo(args, target, output, filename, human.settle, address),
          )
        }),
      {
        observe: (role) => printer(role, args, output.printMessage, output.clean),
        onHold,
        hookTimeout: Option.getOrUndefined(args.hookTimeout),
      },
    )
    return Option.isSome(args.hookTimeout)
      ? run.pipe(Effect.provideService(HookTimeout, Duration.millis(millisOf(args.hookTimeout.value))))
      : run
  })

// The first Ctrl-C asks every live execution to stop after its current operation, and starts no run for a start
// obligation after it. The second interrupts each, and its run settles idle while the thread stays open. A Ctrl-C after
// that ends the process. Fix round 1, finding 9: a blocking call of this process, a creation hook's included, is an
// operation the first Ctrl-C lets finish.
const answerInterrupts = (
  supervisor: ThreadSupervisor["Service"],
  label: () => string,
  identify: typeof note,
  onStop: () => void,
) =>
  Effect.gen(function* () {
    const take = Queue.take(yield* (yield* Interrupts).listen)
    yield* take
    const stop = yield* firstStop(supervisor)
    if (!stop.stopped && localWaits().size === 0) {
      return yield* Effect.interrupt
    }
    onStop()
    yield* identify(`stopping ${label()} after its current operation. ${stop.held} Press Ctrl-C again to abort it.`)
    yield* take
    if (!(yield* supervisor.abortAll(true))) {
      return yield* Effect.interrupt
    }
  }).pipe(
    Effect.scoped,
    Effect.andThen(Effect.suspend(() => identify(`aborting ${label()}`))),
    Effect.andThen(Effect.never),
  )

export const runCommand = Command.make(
  "run",
  {
    agent: Argument.String("agent").pipe(Argument.withDescription("The agent that receives the message")),
    ...deliveryFlags,
    db: Flag.String("db").pipe(
      Flag.withDescription("The SQLite database file. Without it the thread lives in memory and ends with the run."),
      Flag.withDefault(":memory:"),
    ),
  },
  (args) => deliver(args, { agent: args.agent }),
).pipe(Command.withDescription("Send one message to an agent and print its replies"))
