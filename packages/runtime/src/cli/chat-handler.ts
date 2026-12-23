import type { Message, ThreadStatus } from "@standardagents/spec"
import { Cause, Console, Deferred, Effect, Exit, Fiber, FileSystem, Function, Option, Queue, Scheduler } from "effect"
import { chatConsole, Interrupts, openChatTerminal } from "#platform"
import { CommandFailed, fail, note } from "#runtime/cli/flags.ts"
import { chatAsks, humanAnswers } from "#runtime/cli/human-answer.ts"
import type { Parked, Printer } from "#runtime/cli/human-answer.ts"
import {
  escapeControls,
  firstStop,
  holdNote,
  isModelMessage,
  printsEvent,
  quietTree,
  requestText,
  toolCallLine,
  withOutput,
  withProject,
} from "#runtime/cli/shared.ts"
import { toolCallsOf } from "#runtime/execution/assemble.ts"
import { localWaits } from "#runtime/execution/blocking.ts"
import { learnRow } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { observedMessage } from "#runtime/execution/response.ts"
import type { ExecutionEvent, ExecutionOptions, RunOutcome } from "#runtime/execution/step.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import type { Delivery, WaitingHolder } from "#runtime/execution/ThreadSupervisor.ts"
import { formatTraceEntry } from "#runtime/execution/trace.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { ThreadTerminated } from "#runtime/store/model.ts"
import type { Thread } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

const shellWord = (word: string) =>
  /^[a-zA-Z0-9_./:@%+=,-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`

// A reply prints its content and its tool calls. Any other message prints as one line from elsewhere.
const formatLines = (raw: Message, chat: Printing, reply: boolean) => {
  const message = chat.known.values.size ? observedMessage(raw, redactor(chat.known.values)) : raw
  const content = message.content ?? ""
  if (message.role === "tool") {
    const label = `[tool result] ${chat.clean(String(message.name))}`
    const text = chat.clean(content).replaceAll(/[\n\u2028\u2029]/gu, " ")
    if (message.tool_status !== "success") {
      return [`${label} error: ${text}`]
    }
    if (!text) {
      return [`${label} ok`]
    }
    const preview = chat.fullResults ? text : text.replace(/^(?<prefix>.{200}).+$/su, "$<prefix>...")
    return [`${label} ok: ${preview}`]
  }
  if (reply) {
    return [
      ...(content ? [chat.clean(content)] : []),
      ...toolCallsOf(message).map((call) => escapeControls(toolCallLine(call, chat.clean))),
    ]
  }
  return message.role === "user" || message.role === "assistant" ? [chat.clean(`[elsewhere] ${content}`)] : []
}

// The text creation's printer wrote for each message id. Fix round 3, item 5, and recheck 3: a message prints again
// only when its text as printed now differs, as after an edit.
type Printed = Map<string, string>

const messageLines = (message: Message, chat: Conversation, own: boolean) => {
  const printed = chat.printed.get(message.id)
  chat.printed.delete(message.id)
  if (message.silent || own) {
    return []
  }
  const lines = formatLines(message, chat, isModelMessage(message, chat.role))
  return lines.join("\n") === printed ? [] : lines
}

const report = (result: RunOutcome | ThreadStatus) =>
  Effect.gen(function* () {
    const state = "state" in result ? result.state : result.status
    const reason = result.reason ?? "none"
    if (state === "failed" && "error" in result && result.error) {
      const { origin, message } = result.error
      yield* note(`${origin?.startsWith("provider:") ? "provider error" : "error"}: ${message}`)
    }
    if (reason !== "stop_on_response") {
      yield* note(`${state} (${reason})`)
    }
  })

const requireOpen = (thread: Thread) =>
  thread.terminated === null
    ? Effect.void
    : Effect.fail(new ThreadTerminated({ threadId: thread.id, terminated: thread.terminated }))

const openThread = (
  agent: string,
  filename: string,
  requested: Option.Option<string>,
  reportId: (id: string) => Effect.Effect<void>,
  secrets: Set<string>,
  identify: typeof note,
  clean: (text: string) => string,
) =>
  Effect.gen(function* () {
    const threadStore = yield* ThreadStore
    const runStore = yield* RunStore
    const messageStore = yield* MessageStore
    if (Option.isNone(requested)) {
      const { id } = yield* createThread(agent, secrets, (id) =>
        filename === ":memory:"
          ? Effect.andThen(reportId(id), note("no --db, so the thread lives in memory and ends with this chat"))
          : reportId(id),
      )
      return { id, cursor: 0 }
    }
    const id = requested.value
    const opened = yield* threadStore.transaction(
      Effect.gen(function* () {
        const thread = yield* threadStore
          .getThread(id)
          .pipe(Effect.catchTag("ThreadNotFound", () => fail(`no thread ${id} in ${filename}`)))
        if (thread.agentId !== agent) {
          return yield* fail(`thread ${id} belongs to agent ${clean(thread.agentId)}, not ${clean(agent)}`, identify)
        }
        yield* requireOpen(thread)
        const run = thread.status.state === "running" ? yield* runStore.recoverThread(id, false) : undefined
        return {
          status: run?.thread.status ?? thread.status,
          pid: run?.kind === "alive" ? run.pid : null,
          cursor: yield* messageStore.latestMessageSeq(id),
        }
      }),
    )
    yield* reportId(id)
    yield* note(
      opened.pid === null
        ? `${opened.status.state} (${opened.status.reason ?? "none"})`
        : `running in process ${opened.pid}, so a line you type waits in its queue`,
    )
    return { id, cursor: opened.cursor }
  })

// A child's output reaches the chat as an event of another thread, labelled with the child's name. The chat prints it
// whenever spindle run would (printsEvent), and like the chat's own messages, never when it is silent. printed collects
// the text of each message it writes.
const childOutput = (
  chat: Printing,
  event: ExecutionEvent,
  write: (text: string) => Effect.Effect<void>,
  printed?: Printed,
) =>
  event.type !== "message" || event.message.silent || !printsEvent(event, chat.role)
    ? Effect.void
    : Effect.suspend(() => {
        const lines = formatLines(event.message, chat, true)
        return Effect.ensuring(
          Effect.forEach(lines, (line) => write(`${line}\n`), { concurrency: 1, discard: true }),
          Effect.sync(() => printed?.set(event.message.id, lines.join("\n"))),
        )
      })

const childLines = (
  chat: Conversation,
  event: Extract<ExecutionEvent, { type: "message" }>,
  write: (text: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const own = yield* MessageStore.use((store) => store.getMessage(chat.id, event.message.id))
    if (own === null) {
      yield* childOutput(chat, event, write)
    }
  })

type SendError = Effect.Error<ReturnType<ThreadSupervisor["Service"]["send"]>>
type Turn = Fiber.Fiber<Delivery, SendError>
type Event =
  | { kind: "interrupt" | "closed" }
  | { kind: "poll"; ack: Deferred.Deferred<undefined> }
  | { kind: "line"; line: string | null }
  | { kind: "admitted"; seq: number }
  | { kind: "waiting"; holder: WaitingHolder }
  | { kind: "record"; event: ExecutionEvent; ack: Deferred.Deferred<undefined> }
  | { kind: "written"; ack: Deferred.Deferred<undefined> }
  | { kind: "settled"; settlement: Execution["settlement"] }
  | { kind: "done"; turn: Turn; exit: Exit.Exit<Delivery, SendError> }
  | { kind: "ask"; row: Parked; ack: Deferred.Deferred<undefined> }

// Fix round 2, item C: chat --thread runs its tree's owed work while it sits at the prompt. A first Ctrl-C there that
// stops a run holds its tree, and the prompt drains: it ignores lines and ends the chat once the tree is quiet. The
// second Ctrl-C aborts, and the third ends the chat. Quality review, finding 3: a Ctrl-C while stopping or draining
// only aborts, and never writes the stop's hold again, which a peer's send may have cleared since.
type Phase =
  | { kind: "prompt"; draining?: "stopped" | "aborted" }
  | { kind: "running" | "waiting" | "stopping" | "closing"; turn: Turn; admitted: boolean }

interface Conversation {
  readonly known: Secrets
  readonly id: string
  readonly cursor: number
  readonly role: Message["role"]
  readonly identify: typeof note
  readonly clean: (text: string) => string
  readonly fullResults: boolean
  readonly trace: boolean
  readonly dumpRequests: boolean
  // The text creation's printer wrote for each message id.
  readonly printed: Printed
  // Server rule 23: makes the conversation's printer and hold note this process's, for every run it claims.
  readonly serveTurns: (own: Pick<ExecutionOptions, "observe" | "onHold">) => void
}

type Printing = Pick<Conversation, "known" | "clean" | "fullResults" | "role">

type Terminal = Effect.Success<typeof openChatTerminal>
type Ending = "input" | "closed"

// Chat's close handling: the end of input ends the chat, and a closed output fails it.
const finish = (terminal: Terminal, ending: Ending) =>
  Effect.gen(function* () {
    if (ending === "input") {
      yield* terminal.write("\n")
    }
    const closed = ending === "closed" || (yield* terminal.isOutputClosed)
    if (closed) {
      yield* note("standard output is closed")
    }
    return closed ? ("closed" as const) : ending
  })

// What the thread's creation and the conversation after it share (ownership decision 5, fix round 1, finding 9).
interface Controls {
  readonly terminal: Terminal
  readonly human: Effect.Success<ReturnType<typeof humanAnswers>>
  readonly interrupts: Queue.Dequeue<void>
}

// A Ctrl-C with no stop under way, or a closed output. The first Ctrl-C asks a typed turn's run, or at the prompt what
// this process runs, to stop, and holds what it stopped, and a prompt that stopped something drains. A closed output
// during a turn's stop writes no hold again. It returns the next phase, or undefined when the chat ends now.
const firstInterrupt = Effect.fnUntraced(function* (
  supervisor: ThreadSupervisor["Service"],
  threadId: string,
  phase: Phase,
  ending: Ending,
  events: Queue.Queue<Event>,
) {
  const stopping = phase.kind === "running" || (phase.kind === "prompt" && !phase.draining && ending === "input")
  const stop = stopping ? yield* firstStop(supervisor) : undefined
  if (phase.kind !== "stopping" && !stop?.stopped) {
    return undefined
  }
  if (phase.kind !== "prompt" && ending === "closed") {
    return { ...phase, kind: "closing" } satisfies Phase
  }
  yield* note(`stopping after the current operation. ${stop?.held} Press Ctrl-C again to abort.`)
  if (phase.kind !== "prompt") {
    return { ...phase, kind: "stopping" } satisfies Phase
  }
  const quiet = Effect.ignore(quietTree(supervisor, threadId))
  yield* Effect.forkScoped(Effect.andThen(quiet, Queue.offer(events, { kind: "line", line: null })))
  return { kind: "prompt", draining: "stopped" } satisfies Phase
})

interface ChatLoop {
  readonly chat: Conversation
  readonly events: Queue.Queue<Event>
  readonly own: Set<number>
  readonly terminal: Terminal
  readonly messageStore: MessageStore["Service"]
  readonly threadStore: ThreadStore["Service"]
  readonly supervisor: ThreadSupervisor["Service"]
  readonly asks: Effect.Success<ReturnType<typeof chatAsks>>
  readonly offer: (event: Event) => Effect.Effect<boolean>
  // Everything the chat shows goes through one printer, in order. So a slow reader of standard output holds the printer
  // and never the loop, and a Ctrl-C acts at once. What must follow the text, such as a run's acknowledgement, is
  // printed too.
  readonly print: <R>(step: Effect.Effect<unknown, never, R>) => Effect.Effect<void, never, R>
  readonly write: (text: string) => Effect.Effect<void>
  cursor: number
  // How many presses of Ctrl-C the printer has not reached.
  pressed: number
  previous: { settlement: Execution["settlement"]; ready: boolean } | undefined
  phase: Phase
  poll: Fiber.Fiber<never> | undefined
}

const flush = (loop: ChatLoop) =>
  Effect.gen(function* () {
    const rows = yield* loop.messageStore.messagesAfter(loop.chat.id, loop.cursor)
    if (rows.length) {
      for (const row of yield* loop.threadStore.listEnv(loop.chat.id)) {
        learnRow(loop.chat.known, row)
      }
    }
    for (const row of rows) {
      const sent = row.admission !== null && loop.own.delete(row.admission)
      for (const line of messageLines(row.message, loop.chat, sent)) {
        yield* loop.write(`${line}\n`)
      }
      loop.cursor = row.seq
    }
  })

const requireThreadOpen = (loop: ChatLoop) => Effect.flatMap(loop.threadStore.getThread(loop.chat.id), requireOpen)

const prompt = (loop: ChatLoop) =>
  Effect.gen(function* () {
    loop.phase = { kind: "prompt" }
    yield* loop.print(loop.asks.drop)
    yield* loop.write("> ")
    const read = Effect.flatMap(loop.terminal.readLine, (line) => loop.offer({ kind: "line", line }))
    yield* loop.print(Effect.forkScoped(read))
  })

const finishPrevious = (loop: ChatLoop) =>
  Effect.gen(function* () {
    if (!loop.previous) {
      return
    }
    const outcome = yield* loop.previous.settlement.await
    loop.previous = undefined
    yield* flush(loop)
    yield* loop.print(report(outcome))
  })

const onLine = (loop: ChatLoop, line: string | null) =>
  Effect.gen(function* () {
    if (line === null) {
      return "input" as const
    }
    if (loop.phase.kind === "prompt" && loop.phase.draining) {
      return undefined
    }
    if (!loop.terminal.isTerminal) {
      yield* loop.write(loop.chat.clean(`${line}\n`))
    }
    if (line.trim() === "") {
      yield* requireThreadOpen(loop)
      yield* prompt(loop)
      return undefined
    }
    if (loop.previous?.ready) {
      yield* finishPrevious(loop)
    }
    yield* flush(loop)
    // The turn ends once the thread's subtree is quiet, so this loop keeps printing the children's output.
    const turn = yield* Effect.forkScoped(
      loop.supervisor
        .send(loop.chat.id, line, {
          onAdmitted: (seq) => {
            Queue.offerUnsafe(loop.events, { kind: "admitted", seq })
          },
          onWaiting: (holder) => Effect.asVoid(loop.offer({ kind: "waiting", holder })),
        })
        .pipe(Effect.tap(() => loop.asks.settle(loop.chat.id))),
    )
    turn.addObserver((exit) => Queue.offerUnsafe(loop.events, { kind: "done", turn, exit }))
    loop.phase = { kind: "running", turn, admitted: false }
    return undefined
  })

const onWaiting = (loop: ChatLoop, holder: WaitingHolder) =>
  Effect.gen(function* () {
    const { phase } = loop
    if (phase.kind !== "running" && phase.kind !== "waiting") {
      return
    }
    phase.kind = "waiting"
    yield* loop.print(
      loop.chat.identify(
        holder.kind === "local" && holder.operation
          ? `${loop.chat.clean(holder.operation)} has not returned, so the line waits in the queue until it does`
          : `thread ${loop.chat.id} is running in process ${holder.pid}, so the line waits in its queue`,
      ),
    )
    if (holder.kind === "remote" && !loop.poll) {
      loop.poll = yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* Effect.sleep("50 millis")
            const ack = yield* Deferred.make<undefined>()
            yield* loop.offer({ kind: "poll", ack })
            yield* Deferred.await(ack)
          }),
        ),
      )
    }
  })

const onRecord = (loop: ChatLoop, { event: record, ack }: Extract<Event, { kind: "record" }>) =>
  Effect.gen(function* () {
    const { phase } = loop
    if (phase.kind === "prompt" || phase.kind === "closing") {
      yield* Deferred.succeed(ack, undefined)
      return
    }
    if (phase.kind === "waiting") {
      phase.kind = "running"
    }
    yield* finishPrevious(loop)
    if (record.type === "message") {
      yield* Effect.andThen(flush(loop), childLines(loop.chat, record, loop.write))
    }
    if (record.type === "trace" && loop.chat.trace) {
      yield* loop.write(loop.chat.clean(`${formatTraceEntry(record.entry)}\n`))
    }
    if (record.type === "request" && loop.chat.dumpRequests) {
      yield* loop.write(loop.chat.clean(`${requestText(record.request)}\n`))
    }
    yield* loop.print(loop.offer({ kind: "written", ack }))
  })

// The run goes on once its record is printed, and stops first when nobody reads the output any more.
const onWritten = (loop: ChatLoop, ack: Deferred.Deferred<undefined>) =>
  Effect.gen(function* () {
    const { phase } = loop
    const turning = phase.kind !== "prompt" && phase.kind !== "closing"
    if (turning && (yield* loop.terminal.isOutputClosed) && (yield* loop.supervisor.stop(loop.chat.id))) {
      phase.kind = "closing"
    }
    yield* Deferred.succeed(ack, undefined)
  })

const onDone = (loop: ChatLoop, event: Extract<Event, { kind: "done" }>) =>
  Effect.gen(function* () {
    const { phase } = loop
    if (phase.kind === "prompt" || phase.turn !== event.turn) {
      return undefined
    }
    if (phase.kind === "closing") {
      return "closed" as const
    }
    if (Exit.isSuccess(event.exit)) {
      yield* finishPrevious(loop)
      yield* flush(loop)
      yield* requireThreadOpen(loop)
      yield* loop.print(report(event.exit.value.outcome ?? event.exit.value.status))
    } else {
      const error = Cause.squash(event.exit.cause)
      if (error instanceof ThreadTerminated) {
        return yield* error
      }
      const problem = phase.admitted ? "the line was sent, but the run could not finish" : "the line was not sent"
      yield* loop.print(note(`${problem}: ${describeCause(error)}`))
    }
    yield* prompt(loop)
    return undefined
  })

const onInterrupt = (loop: ChatLoop, kind: "closed" | "interrupt") =>
  Effect.gen(function* () {
    const { phase } = loop
    if (phase.kind === "closing") {
      return undefined
    }
    const ending: Ending = kind === "closed" ? "closed" : "input"
    const draining = phase.kind === "prompt" ? phase.draining : undefined
    if (kind === "interrupt" && (phase.kind === "stopping" || draining === "stopped")) {
      yield* note("aborting the run")
      const settlement = yield* loop.supervisor.abort(loop.chat.id)
      yield* loop.supervisor.abortAll(false)
      if (settlement) {
        loop.previous = { settlement, ready: false }
        yield* Effect.forkScoped(
          Effect.andThen(Effect.exit(settlement.await), loop.offer({ kind: "settled", settlement })),
        )
      }
      if (phase.kind === "prompt") {
        loop.phase = { kind: "prompt", draining: "aborted" }
      } else {
        yield* Fiber.interrupt(phase.turn)
        yield* prompt(loop)
      }
      return undefined
    }
    const next: Phase | undefined = yield* firstInterrupt(loop.supervisor, loop.chat.id, phase, ending, loop.events)
    if (next === undefined) {
      return ending
    }
    loop.phase = next
    return undefined
  })

const onPress = (loop: ChatLoop) =>
  Effect.gen(function* () {
    const ending = yield* onInterrupt(loop, "interrupt")
    // The output was stuck at an earlier press too, so the chat ends without it.
    if (ending !== undefined && loop.pressed > 0) {
      yield* loop.terminal.abandon
    }
    loop.pressed += 1
    yield* loop.print(
      Effect.sync(() => {
        loop.pressed -= 1
      }),
    )
    return ending
  })

const handleEvent = (loop: ChatLoop, event: Event) =>
  Effect.gen(function* () {
    switch (event.kind) {
      case "line": {
        return yield* onLine(loop, event.line)
      }
      case "ask": {
        if (loop.phase.kind !== "prompt" && loop.phase.kind !== "closing") {
          yield* loop.print(loop.asks.start(event.row))
        }
        yield* loop.print(Deferred.succeed(event.ack, undefined))
        return undefined
      }
      case "admitted": {
        loop.own.add(event.seq)
        if (loop.phase.kind !== "prompt") {
          loop.phase.admitted = true
        }
        return undefined
      }
      case "waiting": {
        yield* onWaiting(loop, event.holder)
        return undefined
      }
      case "poll": {
        if (loop.phase.kind === "waiting") {
          yield* flush(loop)
        }
        yield* loop.print(Deferred.succeed(event.ack, undefined))
        return undefined
      }
      case "settled": {
        if (loop.previous?.settlement === event.settlement) {
          loop.previous.ready = true
          if (loop.phase.kind !== "prompt") {
            yield* finishPrevious(loop)
          }
        }
        return undefined
      }
      case "record": {
        yield* onRecord(loop, event)
        return undefined
      }
      case "written": {
        yield* onWritten(loop, event.ack)
        return undefined
      }
      case "done": {
        return yield* onDone(loop, event)
      }
      case "closed": {
        return yield* onInterrupt(loop, "closed")
      }
      case "interrupt": {
        return yield* onPress(loop)
      }
      default: {
        return Function.absurd<never>(event)
      }
    }
  })

const stopPoll = (loop: ChatLoop) =>
  Effect.gen(function* () {
    if (loop.poll && loop.phase.kind !== "waiting") {
      yield* Fiber.interrupt(loop.poll)
      loop.poll = undefined
    }
  })

// Waits for the printer to show what is left and then last, which gives the chat's ending. A Ctrl-C meanwhile ends the
// chat without the output that its reader has not taken.
const drain = (loop: ChatLoop, last: Effect.Effect<Ending>) =>
  Effect.gen(function* () {
    const over = yield* Deferred.make<Ending>()
    yield* loop.print(Effect.flatMap(last, (ending) => Deferred.succeed(over, ending)))
    const rest = Effect.flatMap(Queue.take(loop.events), (event) => {
      if (event.kind === "admitted") {
        loop.own.add(event.seq)
      }
      return event.kind === "interrupt" ? loop.terminal.abandon : Effect.void
    })
    return yield* Effect.raceFirst(Deferred.await(over), Effect.forever(rest))
  })

// A transcript acknowledgement must not give pending OS signals an extra event-loop turn.
const promptQueue = <A>() =>
  Queue.make<A>().pipe(Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")))

const converse = (chat: Conversation, events: Queue.Queue<Event>, own: Set<number>, controls: Controls) =>
  Effect.gen(function* () {
    const { terminal, human, interrupts } = controls
    const messageStore = yield* MessageStore
    const threadStore = yield* ThreadStore
    const supervisor = yield* ThreadSupervisor
    const offer = (event: Event) => Queue.offer(events, event)
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Queue.take(interrupts), offer({ kind: "interrupt" }))))
    const steps = yield* promptQueue<Effect.Effect<unknown>>()
    const print: ChatLoop["print"] = (step) =>
      Effect.contextWith((context) => Effect.asVoid(Queue.offer(steps, Effect.provideContext(step, context))))
    yield* Effect.forkScoped(Effect.andThen(terminal.outputClosed, print(offer({ kind: "closed" }))))
    const ended = yield* Deferred.make<undefined>()
    yield* Effect.addFinalizer(() => Deferred.succeed(ended, undefined))
    const observe = (event: ExecutionEvent) =>
      Effect.gen(function* () {
        const ack = yield* Deferred.make<undefined>()
        yield* offer({ kind: "record", event, ack })
        yield* Effect.raceFirst(Deferred.await(ack), Deferred.await(ended))
      })
    const onHold = (operation: string) =>
      chat.identify(holdNote(chat.id, operation, chat.clean, "abort, then once at the prompt to exit"))
    chat.serveTurns({ observe, onHold })
    // Fix round 1, item 8: the poll scans the tree once its observer is ready, so owed work starts before any input.
    supervisor.control(chat.id)
    // Ownership decision 5 and review R1: this loop starts a child's human ask only during a turn, and prompt ends it.
    const asks = yield* chatAsks(terminal, chat, offer, { observe }, human)
    const loop: ChatLoop = {
      chat,
      events,
      own,
      terminal,
      messageStore,
      threadStore,
      supervisor,
      asks,
      offer,
      print,
      write: (text) => print(terminal.write(text)),
      cursor: chat.cursor,
      pressed: 0,
      previous: undefined,
      phase: { kind: "prompt" },
      poll: undefined,
    }
    const turns = Effect.gen(function* () {
      yield* flush(loop)
      yield* prompt(loop)
      while (true) {
        const ending = yield* handleEvent(loop, yield* Queue.take(events))
        if (ending !== undefined) {
          return ending
        }
        yield* stopPoll(loop)
      }
    })
    // A chat that fails shows what came before the failure, as one that ends does.
    const talk = Effect.gen(function* () {
      const outcome = yield* Effect.exit(turns)
      const last = Exit.isSuccess(outcome) ? finish(terminal, outcome.value) : Effect.succeed("closed" as const)
      return yield* Effect.as(outcome, yield* drain(loop, last))
    })
    // A yield between steps would give pending OS signals that extra turn too.
    const printer = Effect.forever(Effect.flatten(Queue.take(steps)), { disableYield: true })
    return yield* Effect.raceFirst(talk, printer)
  })

// Fix round 1, finding 9: Ctrl-C keeps its steps while a creation hook waits on a child. The first asks for a stop, the
// second aborts what runs, and the next ends the chat. With nothing to stop, the first ends it.
const creationInterrupts = (
  supervisor: ThreadSupervisor["Service"],
  interrupts: Queue.Dequeue<void>,
  terminal: Terminal,
) =>
  Effect.gen(function* () {
    yield* Queue.take(interrupts)
    const stop = yield* firstStop(supervisor)
    if (!stop.stopped && localWaits().size === 0) {
      return yield* Effect.interrupt
    }
    yield* note(`stopping after the current operation. ${stop.held} Press Ctrl-C again to abort.`)
    yield* Queue.take(interrupts)
    yield* note("aborting the run")
    yield* supervisor.abortAll(false)
    yield* Queue.take(interrupts)
    yield* terminal.abandon
    return yield* Effect.interrupt
  })

// Ownership decision 5: one terminal, one Ctrl-C listener and one human-answer observer serve the thread's creation and
// the conversation after it, because a creation hook can wait on a child (fix round 1, finding 9). With no terminal, the
// observer follows the non-terminal rules beside the conversation, so no child's answer is read from the input (finding 6).
// Recheck blocker 3: the end of input at a creation hook's prompt ends the chat as it does at a turn's child prompt.
// Recheck blocker 4: serve gets the terminal while the creation owns it, so a child's output prints then, as run does.
const chatting = <A, E, R, E2, R2>(
  filename: string,
  printer: Printer,
  open: Effect.Effect<A, E, R>,
  serve: (terminal: Terminal | undefined) => void,
  talk: (thread: A, controls: Controls) => Effect.Effect<Ending, E2, R2>,
) =>
  Effect.gen(function* () {
    const terminal = yield* openChatTerminal
    const interrupts = yield* (yield* Interrupts).listen
    const ended = yield* Deferred.make<undefined>()
    const human = yield* humanAnswers(
      filename,
      printer,
      terminal,
      Effect.andThen(Deferred.succeed(ended, undefined), Effect.never),
    )
    const watch = Effect.raceFirst(human.holding, creationInterrupts(yield* ThreadSupervisor, interrupts, terminal))
    serve(terminal)
    const thread = yield* Effect.raceFirst(
      Effect.asSome(open),
      Effect.raceFirst(watch, Effect.as(Deferred.await(ended), Option.none<A>())),
    ).pipe(Effect.ensuring(Effect.sync(() => serve(undefined))))
    if (Option.isNone(thread)) {
      return yield* finish(terminal, "input")
    }
    const unattended = terminal.isTerminal ? Effect.never : human.holding
    return yield* Effect.raceFirst(talk(thread.value, { terminal, human, interrupts }), unattended)
  }).pipe(Effect.scoped)

interface ChatArgs {
  readonly agent: string
  readonly dir: Option.Option<string>
  readonly db: Option.Option<string>
  readonly thread: Option.Option<string>
  readonly script: Option.Option<string>
  readonly toolTimeout: readonly string[]
  readonly loadTimeout: number
  readonly fullResults: boolean
  readonly trace: boolean
  readonly dumpRequests: boolean
}

export const chat = (args: ChatArgs) =>
  withOutput(({ secrets, identify, clean }) => {
    const db = Option.getOrElse(args.db, () => ":memory:")
    // The supervisor's default observer prints the creation's output while the creation owns the terminal, and the
    // conversation's after it. Server rule 23: every run this process claims reports to them, whichever send it serves.
    let creation: ((event: ExecutionEvent) => Effect.Effect<void>) | undefined
    let turns: Pick<ExecutionOptions, "observe" | "onHold"> = {}
    const serveTurns = (own: typeof turns) => {
      turns = own
    }
    return withProject(
      Option.getOrElse(args.dir, () => "."),
      db,
      { agent: args.agent, resume: Option.getOrUndefined(args.thread) },
      args.script,
      args.toolTimeout,
      args.loadTimeout,
      secrets,
      (role, filename, known) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          let openedId: string | undefined
          const reportId = (id: string) => {
            openedId = id
            return identify(`thread ${id}`)
          }
          const open = openThread(args.agent, filename, args.thread, reportId, secrets, identify, clean)
          const printing = { known, clean, fullResults: args.fullResults, role }
          const printed: Printed = new Map()
          const serve = (terminal: Terminal | undefined) => {
            creation = terminal && ((event) => childOutput(printing, event, terminal.write, printed))
          }
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const events = yield* promptQueue<Event>()
              const own = new Set<number>()
              const conversation = yield* Effect.exit(
                restore(
                  chatting(filename, { identify, clean }, open, serve, (thread, controls) =>
                    converse(
                      { ...args, ...thread, role, identify, clean, known, printed, serveTurns },
                      events,
                      own,
                      controls,
                    ),
                  ),
                ),
              )
              if (openedId !== undefined) {
                // The scope joins admission even if a signal arrived during its transaction.
                for (const event of yield* Queue.clear(events)) {
                  if (event.kind === "admitted") {
                    own.add(event.seq)
                  }
                }
                const lastAdmission = [...own].at(-1)
                if (filename !== ":memory:" && !(yield* fs.exists(filename))) {
                  return yield* fail(`the database ${db} is gone`)
                }
                const threadStore = yield* ThreadStore
                const runStore = yield* RunStore
                const owner = yield* threadStore.getThread(openedId)
                yield* requireOpen(owner)
                if (lastAdmission !== undefined && (yield* runStore.isQueued(openedId, lastAdmission))) {
                  yield* note("your last line is still queued, and the next run of the thread delivers it")
                }
                if (filename !== ":memory:") {
                  const dir = Option.isSome(args.dir) ? ` --dir ${shellWord(clean(args.dir.value))}` : ""
                  yield* identify(
                    `resume with spindle chat ${shellWord(escapeControls(owner.agentId))} --thread ${shellWord(openedId)} --db ${shellWord(clean(db))}${dir}`,
                  )
                }
              }
              if (Exit.isFailure(conversation)) {
                return yield* Effect.failCause(conversation.cause)
              }
              if (conversation.value === "closed") {
                return yield* new CommandFailed()
              }
            }),
          )
        }),
      {
        observe: () => (event) => (turns.observe ?? creation)?.(event) ?? Effect.void,
        onHold: (operation) => turns.onHold?.(operation) ?? Effect.void,
      },
    )
  }, escapeControls).pipe(Effect.provideService(Console.Console, chatConsole))
