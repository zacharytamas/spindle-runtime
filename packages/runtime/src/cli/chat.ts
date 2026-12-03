import type { Message, ThreadStatus } from "@standardagents/spec"
import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, Option, Queue, Scheduler } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Interrupts, openChatTerminal } from "#platform"
import { chatAsks, humanAnswers, type Parked, type Show } from "#runtime/cli/human-answer.ts"
import {
  CommandFailed,
  deliveryFlags,
  fail,
  holdNote,
  isModelMessage,
  note,
  printsEvent,
  requestText,
  toolCallLine,
  withOutput,
  withProject,
} from "#runtime/cli/shared.ts"
import { toolCallsOf } from "#runtime/execution/assemble.ts"
import { localWaits } from "#runtime/execution/blocking.ts"
import { outputLabel } from "#runtime/execution/child-start.ts"
import type { Execution } from "#runtime/execution/Execution.ts"
import { learnRow, type Secrets } from "#runtime/execution/env.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { observedMessage } from "#runtime/execution/response.ts"
import type { ExecutionEvent, RunOutcome } from "#runtime/execution/step.ts"
import { type Delivery, ThreadSupervisor, type WaitingHolder } from "#runtime/execution/ThreadSupervisor.ts"
import { formatTraceEntry } from "#runtime/execution/trace.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { type Thread, ThreadTerminated } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

const shellWord = (word: string) =>
  /^[a-zA-Z0-9_./:@%+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`

const escapeControls = (text: string) =>
  text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: keep model and tool text from driving the terminal
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .replace(/\p{Bidi_Control}/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)

// A reply prints its content and its tool calls. Any other message prints as one line from elsewhere.
const formatLines = (message: Message, chat: Printing, reply: boolean) => {
  if (chat.known.values.size) message = observedMessage(message, redactor(chat.known.values))
  const content = message.content ?? ""
  if (message.role === "tool") {
    const label = `[tool result] ${chat.clean(String(message.name))}`
    const text = chat.clean(content).replaceAll(/[\n\u2028\u2029]/g, " ")
    if (message.tool_status !== "success") return [`${label} error: ${text}`]
    if (!text) return [`${label} ok`]
    const preview = chat.fullResults ? text : text.replace(/^(.{200}).+$/su, "$1...")
    return [`${label} ok: ${preview}`]
  }
  if (reply)
    return [
      ...(content ? [chat.clean(content)] : []),
      ...toolCallsOf(message).map((call) => escapeControls(toolCallLine(call, chat.clean))),
    ]
  return message.role === "user" || message.role === "assistant" ? [chat.clean(`[elsewhere] ${content}`)] : []
}

// The content creation's printer wrote for each message id. Fix round 3, item 5, and recheck 3: a message prints again
// only when its stored content changed since then.
type Printed = Map<string, string | null>
const printedAs = (printed: Printed, message: Message) => printed.get(message.id) === (message.content ?? null)

const messageLines = (message: Message, chat: Conversation, own: boolean) => {
  const replay = printedAs(chat.printed, message)
  chat.printed.delete(message.id)
  return message.silent || own || replay ? [] : formatLines(message, chat, isModelMessage(message, chat.role))
}

const report = (result: RunOutcome | ThreadStatus) =>
  Effect.gen(function* () {
    const state = "state" in result ? result.state : result.status
    const reason = result.reason ?? "none"
    if (state === "failed" && "error" in result && result.error) {
      const { origin, message } = result.error
      yield* note(`${origin?.startsWith("provider:") ? "provider error" : "error"}: ${message}`)
    }
    if (reason !== "stop_on_response") yield* note(`${state} (${reason})`)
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
        if (thread.agentId !== agent)
          return yield* fail(`thread ${id} belongs to agent ${clean(thread.agentId)}, not ${clean(agent)}`, identify)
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
      opened.pid !== null
        ? `running in process ${opened.pid}, so a line you type waits in its queue`
        : `${opened.status.state} (${opened.status.reason ?? "none"})`,
    )
    return { id, cursor: opened.cursor }
  })

// A reply's lines, which a child's output and a creation ask's question print.
const replyLines = (message: Message, chat: Printing, write: (text: string) => Effect.Effect<void>) =>
  Effect.forEach(formatLines(message, chat, true), (line) => write(`${line}\n`), { concurrency: 1, discard: true })

// A child's output reaches the chat as an event of another thread, labelled with the child's name. The chat prints it
// whenever spindle run would (printsEvent), and like the chat's own messages, never when it is silent. printed collects
// the id of each message it writes.
const childOutput = (
  chat: Printing,
  event: ExecutionEvent,
  write: (text: string) => Effect.Effect<void>,
  printed?: Printed,
) =>
  event.type !== "message" || event.message.silent || !printsEvent(event, chat.role)
    ? Effect.void
    : Effect.ensuring(
        replyLines(event.message, chat, write),
        Effect.sync(() => printed?.set(event.message.id, event.message.content ?? null)),
      )

// Fix round 3, item 4: a creation ask shows the child's question from the store, the message at the prompt's position
// when it comes from the side the human answers. The store holds a human side A's incoming message and another
// process's revision, which creation's printer never wrote. A message that printer wrote shows once, and the question
// is labelled as that printer labels a child's output. Recheck 3: the question is the last visible message, it is
// redacted with the child's current secrets, which another process may have added, and it shows again when edited.
const question =
  (chat: Printing, printed: Printed, write: (text: string) => Effect.Effect<void>): Show =>
  (row) =>
    Effect.gen(function* () {
      const message = yield* MessageStore.use((store) => store.visibleAt(row.id, row.position))
      if (message === null || message.role !== (row.due === "a" ? "user" : "assistant")) return
      // A question whose child's secrets cannot be read is not shown.
      const rows = yield* Effect.option(ThreadStore.use((store) => store.listEnv(row.id)))
      if (Option.isNone(rows)) return
      for (const env of rows.value) learnRow(chat.known, env)
      const lines = (event: ExecutionEvent) =>
        event.type !== "message" || printedAs(printed, event.message)
          ? Effect.void
          : Effect.andThen(
              replyLines(event.message, chat, write),
              Effect.sync(() => printed.set(event.message.id, event.message.content ?? null)),
            )
      yield* (yield* outputLabel(row.id))({ observe: lines }).observe({ type: "message", message })
    })

const childLines = (
  chat: Conversation,
  event: Extract<ExecutionEvent, { type: "message" }>,
  write: (text: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const own = yield* MessageStore.use((store) => store.getMessage(chat.id, event.message.id))
    if (own === null) yield* childOutput(chat, event, write)
  })

type SendError = Effect.Error<ReturnType<ThreadSupervisor["Service"]["send"]>>
type Turn = Fiber.Fiber<Delivery, SendError>
type Event =
  | { kind: "interrupt" | "closed" }
  | { kind: "poll"; ack: Deferred.Deferred<void> }
  | { kind: "line"; line: string | null }
  | { kind: "admitted"; seq: number }
  | { kind: "waiting"; holder: WaitingHolder }
  | { kind: "record"; event: ExecutionEvent; ack: Deferred.Deferred<void> }
  | { kind: "settled"; settlement: Execution["settlement"] }
  | { kind: "done"; turn: Turn; exit: Exit.Exit<Delivery, SendError> }
  | { kind: "ask"; row: Parked }

type Phase =
  | { kind: "prompt" }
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
  // The ids of the messages creation's printer wrote.
  readonly printed: Printed
}

type Printing = Pick<Conversation, "known" | "clean" | "fullResults" | "role">

type Terminal = Effect.Success<typeof openChatTerminal>
type Ending = "input" | "closed"

// Chat's close handling: the end of input ends the chat, and a closed output fails it.
const finish = (terminal: Terminal, ending: Ending) =>
  Effect.gen(function* () {
    if (ending === "input") yield* terminal.write("\n")
    const closed = ending === "closed" || (yield* terminal.isOutputClosed)
    if (closed) yield* note("standard output is closed")
    return closed ? ("closed" as const) : ending
  })

// What the thread's creation and the conversation after it share (ownership decision 5, fix round 1, finding 9).
interface Controls {
  readonly terminal: Terminal
  readonly human: Effect.Success<ReturnType<typeof humanAnswers>>
  readonly interrupts: Queue.Dequeue<void>
}

const converse = (chat: Conversation, events: Queue.Queue<Event>, own: Set<number>, controls: Controls) =>
  Effect.gen(function* () {
    const { terminal, human, interrupts } = controls
    const messageStore = yield* MessageStore
    const threadStore = yield* ThreadStore
    const supervisor = yield* ThreadSupervisor
    const offer = (event: Event) => Queue.offer(events, event)
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Queue.take(interrupts), offer({ kind: "interrupt" }))))
    yield* Effect.forkScoped(Effect.andThen(terminal.outputClosed, offer({ kind: "closed" })))
    const write = (text: string) => terminal.write(chat.clean(text))
    let cursor = chat.cursor
    const flush = Effect.gen(function* () {
      const rows = yield* messageStore.messagesAfter(chat.id, cursor)
      if (rows.length) {
        for (const row of yield* threadStore.listEnv(chat.id)) learnRow(chat.known, row)
      }
      for (const row of rows) {
        const sent = row.admission !== null && own.delete(row.admission)
        for (const line of messageLines(row.message, chat, sent)) yield* terminal.write(`${line}\n`)
        cursor = row.seq
      }
    })
    const open = Effect.flatMap(threadStore.getThread(chat.id), requireOpen)
    const prompt = Effect.gen(function* () {
      yield* asks.drop
      yield* write("> ")
      yield* Effect.forkScoped(Effect.flatMap(terminal.readLine, (line) => offer({ kind: "line", line })))
      return { kind: "prompt" } as const
    })
    const ended = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(ended, undefined))
    const observe = (event: ExecutionEvent) =>
      Effect.gen(function* () {
        const ack = yield* Deferred.make<void>()
        yield* offer({ kind: "record", event, ack })
        yield* Effect.raceFirst(Deferred.await(ack), Deferred.await(ended))
      })
    let previous: { settlement: Execution["settlement"]; ready: boolean } | undefined
    const finishPrevious = Effect.gen(function* () {
      if (!previous) return
      const outcome = yield* previous.settlement.await
      previous = undefined
      yield* flush
      yield* report(outcome)
    })
    // Ownership decision 5 and review R1: this loop starts a child's human ask only during a turn, and prompt ends it.
    const asks = yield* chatAsks(terminal, chat.identify, offer, { observe }, human)
    yield* flush
    let phase: Phase = yield* prompt
    let poll: Fiber.Fiber<never> | undefined
    while (true) {
      const event = yield* Queue.take(events)
      switch (event.kind) {
        case "line": {
          if (event.line === null) return yield* finish(terminal, "input")
          if (!terminal.isTerminal) yield* write(`${event.line}\n`)
          if (event.line.trim() === "") {
            yield* open
            phase = yield* prompt
            break
          }
          if (previous?.ready) yield* finishPrevious
          yield* flush
          // The turn ends once the thread's subtree is quiet, so this loop keeps printing the children's output.
          const turn = yield* Effect.forkScoped(
            supervisor
              .send(chat.id, event.line, {
                observe,
                onHold: (operation) =>
                  chat.identify(holdNote(chat.id, operation, chat.clean, "abort, then once at the prompt to exit")),
                onAdmitted: (seq) => {
                  Queue.offerUnsafe(events, { kind: "admitted", seq })
                },
                onWaiting: (holder) => Effect.asVoid(offer({ kind: "waiting", holder })),
              })
              .pipe(Effect.tap(() => asks.settle(chat.id))),
          )
          turn.addObserver((exit) => Queue.offerUnsafe(events, { kind: "done", turn, exit }))
          phase = { kind: "running", turn, admitted: false }
          break
        }
        case "ask":
          if (phase.kind !== "prompt" && phase.kind !== "closing") yield* asks.start(event.row)
          break
        case "admitted":
          own.add(event.seq)
          if (phase.kind !== "prompt") phase.admitted = true
          break
        case "waiting": {
          if (phase.kind !== "running" && phase.kind !== "waiting") break
          phase.kind = "waiting"
          const { holder } = event
          yield* chat.identify(
            holder.kind === "local" && holder.operation
              ? `${chat.clean(holder.operation)} has not returned, so the line waits in the queue until it does`
              : `thread ${chat.id} is running in process ${holder.pid}, so the line waits in its queue`,
          )
          if (holder.kind === "remote" && !poll)
            poll = yield* Effect.forkScoped(
              Effect.forever(
                Effect.gen(function* () {
                  yield* Effect.sleep("50 millis")
                  const ack = yield* Deferred.make<void>()
                  yield* offer({ kind: "poll", ack })
                  yield* Deferred.await(ack)
                }),
              ),
            )
          break
        }
        case "poll":
          if (phase.kind === "waiting") yield* flush
          yield* Deferred.succeed(event.ack, undefined)
          break
        case "settled":
          if (previous?.settlement === event.settlement) {
            previous.ready = true
            if (phase.kind !== "prompt") yield* finishPrevious
          }
          break
        case "record": {
          if (phase.kind !== "prompt" && phase.kind !== "closing") {
            if (phase.kind === "waiting") phase.kind = "running"
            yield* finishPrevious
            const record = event.event
            if (record.type === "message") yield* Effect.andThen(flush, childLines(chat, record, terminal.write))
            if (record.type === "trace" && chat.trace) yield* write(`${formatTraceEntry(record.entry)}\n`)
            if (record.type === "request" && chat.dumpRequests) yield* write(`${requestText(record.request)}\n`)
            if ((yield* terminal.isOutputClosed) && (yield* supervisor.stop(chat.id))) phase.kind = "closing"
          }
          yield* Deferred.succeed(event.ack, undefined)
          break
        }
        case "done":
          if (phase.kind === "prompt" || phase.turn !== event.turn) break
          if (phase.kind === "closing") return yield* finish(terminal, "closed")
          if (Exit.isSuccess(event.exit)) {
            yield* finishPrevious
            yield* flush
            yield* open
            yield* report(event.exit.value.outcome ?? event.exit.value.status)
          } else {
            const error = Cause.squash(event.exit.cause)
            if (error instanceof ThreadTerminated) return yield* error
            const problem = phase.admitted ? "the line was sent, but the run could not finish" : "the line was not sent"
            yield* note(`${problem}: ${describeCause(error)}`)
          }
          phase = yield* prompt
          break
        case "closed":
        case "interrupt": {
          if (phase.kind === "closing") break
          const ending = event.kind === "closed" ? "closed" : "input"
          if (phase.kind === "prompt" || phase.kind === "waiting" || !(yield* supervisor.stopAll))
            return yield* finish(terminal, ending)
          if (event.kind === "closed") phase.kind = "closing"
          else if (phase.kind === "stopping") {
            yield* note("aborting the run")
            const settlement = yield* supervisor.abort(chat.id)
            yield* supervisor.abortAll(false)
            if (settlement) {
              previous = { settlement, ready: false }
              yield* Effect.forkScoped(
                Effect.andThen(Effect.exit(settlement.await), offer({ kind: "settled", settlement })),
              )
            }
            yield* Fiber.interrupt(phase.turn)
            phase = yield* prompt
          } else {
            phase.kind = "stopping"
            yield* note("stopping after the current operation. Press Ctrl-C again to abort.")
          }
          break
        }
      }
      if (poll && phase.kind !== "waiting") {
        yield* Fiber.interrupt(poll)
        poll = undefined
      }
    }
  })

// Fix round 1, finding 9: Ctrl-C keeps its steps while a creation hook waits on a child. The first asks for a stop, the
// second aborts what runs, and the next ends the chat. With nothing to stop, the first ends it.
const creationInterrupts = (supervisor: ThreadSupervisor["Service"], interrupts: Queue.Dequeue<void>) =>
  Effect.gen(function* () {
    yield* Queue.take(interrupts)
    if (!(yield* supervisor.stopAll) && localWaits().size === 0) return yield* Effect.interrupt
    yield* note("stopping after the current operation. Press Ctrl-C again to abort.")
    yield* Queue.take(interrupts)
    yield* note("aborting the run")
    yield* supervisor.abortAll(false)
    yield* Queue.take(interrupts)
    return yield* Effect.interrupt
  })

// Ownership decision 5: one terminal, one Ctrl-C listener and one human-answer observer serve the thread's creation and
// the conversation after it, because a creation hook can wait on a child (fix round 1, finding 9). With no terminal, the
// observer follows the non-terminal rules beside the conversation, so no child's answer is read from the input (finding 6).
// Recheck blocker 3: the end of input at a creation hook's prompt ends the chat as it does at a turn's child prompt.
// Recheck blocker 4: serve gets the terminal while the creation owns it, so a child's output prints then, as run does.
const chatting = <A, E, R, E2, R2>(
  filename: string,
  identify: typeof note,
  open: Effect.Effect<A, E, R>,
  serve: (terminal: Terminal | undefined) => void,
  show: (terminal: Terminal) => Show,
  talk: (thread: A, controls: Controls) => Effect.Effect<Ending, E2, R2>,
) =>
  Effect.gen(function* () {
    const terminal = yield* openChatTerminal
    const interrupts = yield* (yield* Interrupts).listen
    const ended = yield* Deferred.make<void>()
    const human = yield* humanAnswers(
      filename,
      identify,
      terminal,
      Effect.andThen(Deferred.succeed(ended, undefined), Effect.never),
      show(terminal),
    )
    const watch = Effect.raceFirst(human.holding, creationInterrupts(yield* ThreadSupervisor, interrupts))
    serve(terminal)
    const thread = yield* Effect.raceFirst(
      Effect.map(open, Option.some),
      Effect.raceFirst(watch, Effect.as(Deferred.await(ended), Option.none<A>())),
    ).pipe(Effect.ensuring(Effect.sync(() => serve(undefined))))
    if (Option.isNone(thread)) return yield* finish(terminal, "input")
    const unattended = terminal.isTerminal ? Effect.never : human.holding
    return yield* Effect.raceFirst(talk(thread.value, { terminal, human, interrupts }), unattended)
  }).pipe(Effect.scoped)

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
    withOutput(({ secrets, identify, clean }) => {
      const db = Option.getOrElse(args.db, () => ":memory:")
      // The supervisor's default observer, which prints only while the thread's creation owns the terminal.
      let creation: ((event: ExecutionEvent) => Effect.Effect<void>) | undefined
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
            const show = (terminal: Terminal) => question(printing, printed, terminal.write)
            return yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                // A transcript acknowledgement must not give pending OS signals an extra event-loop turn.
                const events = yield* Queue.make<Event>().pipe(
                  Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
                )
                const own = new Set<number>()
                const conversation = yield* Effect.exit(
                  restore(
                    chatting(filename, identify, open, serve, show, (thread, controls) =>
                      converse({ ...args, ...thread, role, identify, clean, known, printed }, events, own, controls),
                    ),
                  ),
                )
                if (openedId !== undefined) {
                  // The scope joins admission even if a signal arrived during its transaction.
                  for (const event of yield* Queue.clear(events)) if (event.kind === "admitted") own.add(event.seq)
                  const lastAdmission = [...own].at(-1)
                  if (filename !== ":memory:" && !(yield* fs.exists(filename)))
                    return yield* fail(`the database ${db} is gone`)
                  const threadStore = yield* ThreadStore
                  const runStore = yield* RunStore
                  const owner = yield* threadStore.getThread(openedId)
                  yield* requireOpen(owner)
                  if (lastAdmission !== undefined && (yield* runStore.isQueued(openedId, lastAdmission)))
                    yield* note("your last line is still queued, and the next run of the thread delivers it")
                  if (filename !== ":memory:") {
                    const dir = Option.isSome(args.dir) ? ` --dir ${shellWord(clean(args.dir.value))}` : ""
                    yield* identify(
                      `resume with spindle chat ${shellWord(escapeControls(owner.agentId))} --thread ${shellWord(openedId)} --db ${shellWord(clean(db))}${dir}`,
                    )
                  }
                }
                if (Exit.isFailure(conversation)) return yield* Effect.failCause(conversation.cause)
                if (conversation.value === "closed") return yield* new CommandFailed()
              }),
            )
          }),
        () => (event) => creation?.(event) ?? Effect.void,
      )
    }, escapeControls),
).pipe(
  Command.withDescription(
    "Chat with an agent on one thread until end of input or Ctrl-C. The terminal limits typed or pasted lines (1,024 bytes or more never arrive on macOS), so pipe longer input into chat or use spindle send.",
  ),
)
