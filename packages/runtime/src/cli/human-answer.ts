import { Deferred, Effect, Fiber } from "effect"
import { fail, note } from "#runtime/cli/flags.ts"
import { escapeControls, quietTree } from "#runtime/cli/shared.ts"
import type { Output } from "#runtime/cli/shared.ts"
import { localWaits } from "#runtime/execution/blocking.ts"
import { threadProjector } from "#runtime/execution/projection.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { describeCause, someIndex } from "#runtime/untrusted.ts"

// Ownership decision 5: a command asks for the answer of a descendant that awaits a human, because the default
// database is :memory: and no other terminal can reach it. The lines below are the decision's exact text.

export type Parked = Effect.Success<ReturnType<SubagentStore["Service"]["parkedHumans"]>>[number]

const POLL = "250 millis"

const promptLine = (row: Parked) => `child ${row.id} (${row.relationship}) awaits a human:`
const instruction = (row: Parked, db: string) =>
  `child ${row.id} (${row.relationship}) awaits a human. Answer with: spindle send --db ${db} ${row.id} -m '<answer>'`
const memoryAbort = (row: Parked) =>
  `child ${row.id} awaits a human, and an in-memory thread cannot be answered from another process. Run with --db <file>.`
const memoryEnd = (row: Parked) => `child ${row.id} awaits a human. The in-memory thread ends with this command.`

// Review R1: the parked descendants under a wait of this process whose subtree has nothing else to run.
const heldAsks = Effect.suspend(() => {
  const children = [...localWaits()]
  return children.length === 0 ? Effect.succeed([]) : SubagentStore.use((store) => store.parkedHumans(children, true))
})

type SendOptions = Parameters<ThreadSupervisor["Service"]["send"]>[2]

// The child as it is now, when it still awaits a human.
const current = (shown: Parked) =>
  Effect.map(
    SubagentStore.use((store) => store.parkedHumans([shown.id], false)),
    (rows) => rows.find((row) => row.id === shown.id),
  )

type Sent = "sent" | "stale" | "failed"

// Review R10: the line is admitted only while the child still shows the session, due side, and revision of the prompt,
// read in the admission's own transaction. Rule 22: send stores it in the child's human perspective, as user for a
// human side B and as assistant for a human side A. Fix round 1, finding 7: the delivery runs on in the command's scope
// once the line is admitted, so the reader gives up the terminal then, and a prompt the delivery starts can read it.
const sendAnswer = (identify: typeof note, shown: Parked, line: string, options: SendOptions) =>
  Effect.gen(function* () {
    const store = yield* SubagentStore
    const admitIf = Effect.map(store.parkedHumans([shown.id], false), (rows) =>
      someIndex(
        rows,
        (row) =>
          row.id === shown.id &&
          row.session === shown.session &&
          row.due === shown.due &&
          row.revision === shown.revision,
      ),
    )
    const outcome = yield* Deferred.make<Sent>()
    const settle = (sent: Sent) => Deferred.doneUnsafe(outcome, Effect.succeed(sent))
    const onAdmitted = (seq: number) => {
      options?.onAdmitted?.(seq)
      settle("sent")
    }
    yield* ThreadSupervisor.use((supervisor) =>
      supervisor.send(shown.id, line, { ...options, admitIf, onAdmitted }),
    ).pipe(
      Effect.catchTag("QueueRefused", () => Effect.sync(() => settle("stale"))),
      Effect.catch((error) =>
        Deferred.isDoneUnsafe(outcome)
          ? identify(`the answer to child ${shown.id} was sent, but its run could not finish: ${describeCause(error)}`)
          : Effect.andThen(
              identify(`the answer to child ${shown.id} was not sent: ${describeCause(error)}`),
              Effect.sync(() => settle("failed")),
            ),
      ),
      Effect.ensuring(Effect.sync(() => settle("failed"))),
      Effect.forkScoped,
    )
    return yield* Deferred.await(outcome)
  })

export type Printer = Pick<Output, "identify" | "clean">

// M3b-3: what the human is asked, redacted as a read of the child redacts it and then with what the command knows. It is
// escaped last, because an escaped secret no longer matches. The prompt carries the revision the question was read at,
// so an answer to text that has since changed is stale.
const showQuestion = ({ identify, clean }: Printer, row: Parked) =>
  Effect.gen(function* () {
    const asked = yield* SubagentStore.use((store) => store.askedOf(row.id, row.due))
    if (asked === undefined) {
      return row
    }
    if (asked.content?.trim()) {
      const { content } = asked
      yield* threadProjector(row.id).pipe(
        Effect.flatMap(({ text }) => identify(`question: ${escapeControls(clean(text(content)))}`)),
        // Without the child's secrets the text cannot be redacted, so it is not shown. The human can still answer. A
        // stored classification that does not open is a defect already.
        Effect.orDie,
        Effect.catchDefect((defect) => note(`the question cannot be shown: ${describeCause(defect)}`)),
      )
    }
    return { ...row, revision: asked.revision }
  })

// The prompt shows again, for the child as it is now, until a typed line is admitted or the child no longer waits.
const answer = (terminal: Terminal, printer: Printer, row: Parked, options: SendOptions) =>
  Effect.gen(function* () {
    let shown: Parked | undefined = row
    while (shown !== undefined) {
      shown = yield* showQuestion(printer, shown)
      yield* printer.identify(promptLine(shown))
      const line = yield* terminal.readLine
      if (line === null) {
        return "closed" as const
      }
      if ((yield* sendAnswer(printer.identify, shown, line, options)) !== "stale") {
        return "answered" as const
      }
      shown = yield* current(shown)
    }
    return "gone" as const
  })

interface Terminal {
  readonly isTerminal: boolean
  readonly readLine: Effect.Effect<string | null>
}
type Asked = Effect.Success<ReturnType<typeof answer>>

// The parked descendants of the addressed thread, which a command asks for once its subtree is quiet.
const parkedBelow = (threadId: string) =>
  Effect.map(
    SubagentStore.use((store) => store.parkedHumans([threadId], false)),
    (rows) => rows.filter((row) => row.id !== threadId),
  )

// What every command shares: holding asks beside delivery from the moment the thread exists (review R1), and settle
// asks for each parked descendant of the quiet subtree before the command returns. Fix round 1, finding 10: the end of
// input closes the terminal for every later ask, and those follow the rules for a command with no terminal. Recheck
// blocker 3: a command that ends at the end of input passes closed, which a holding ask runs in their place.
export const humanAnswers = Effect.fnUntraced(function* (
  db: string,
  printer: Printer,
  terminal: Terminal,
  closed?: Effect.Effect<never>,
) {
  const supervisor = yield* ThreadSupervisor
  const { identify } = printer
  const memory = db === ":memory:"
  const printed = new Set<string>()
  let interactive = terminal.isTerminal
  const once = (row: Parked, line: string) =>
    printed.has(row.id)
      ? Effect.void
      : Effect.andThen(
          Effect.sync(() => printed.add(row.id)),
          identify(line),
        )
  // With no terminal, a wait holds the tree: a file-backed line prints once, and an in-memory tree aborts.
  const unattended = (row: Parked) =>
    memory
      ? Effect.andThen(supervisor.abortAll(true), fail(memoryAbort(row), identify))
      : once(row, instruction(row, db))
  // With no terminal, the tree is quiet: each child's line prints once.
  const ending = (row: Parked) => once(row, memory ? memoryEnd(row) : instruction(row, db))
  const direct = (row: Parked) => answer(terminal, printer, row, undefined)
  const held = (row: Parked) =>
    Effect.gen(function* () {
      if (interactive) {
        if ((yield* direct(row)) !== "closed") {
          return
        }
        interactive = false
        if (closed) {
          return yield* closed
        }
      }
      yield* unattended(row)
    })
  const holding = Effect.forever(
    Effect.andThen(
      Effect.flatMap(heldAsks, (rows) => Effect.forEach(rows, held, { concurrency: 1, discard: true })),
      Effect.sleep(POLL),
    ),
  )
  const settle = (threadId: string, ask: typeof direct = direct) =>
    Effect.gen(function* () {
      while (true) {
        yield* quietTree(supervisor, threadId)
        const rows = yield* parkedBelow(threadId)
        if (!interactive) {
          return yield* Effect.forEach(rows, ending, { concurrency: 1, discard: true })
        }
        if (rows[0] === undefined) {
          return
        }
        if ((yield* ask(rows[0])) === "closed") {
          interactive = false
        }
      }
    })
  return { holding, settle }
})

type AskEvent =
  | { readonly kind: "ask"; readonly row: Parked; readonly ack: Deferred.Deferred<undefined> }
  | { readonly kind: "line"; readonly line: null }

// spindle chat: a poll offers its loop an ask, which the loop starts only during a turn, so one reader takes each line.
// The ask prompts and reads until a line is admitted (review R10), and the end of input goes to the loop as its own. drop
// ends an ask that a new prompt of the loop replaces, and an answer already admitted runs on. Fix round 1, finding 8:
// settle ends a turn as a command does before it returns, asking through the same reader for each parked descendant.
export const chatAsks = Effect.fnUntraced(function* (
  terminal: Terminal,
  printer: Printer,
  offer: (event: AskEvent) => Effect.Effect<unknown>,
  options: SendOptions,
  human: Effect.Success<ReturnType<typeof humanAnswers>>,
) {
  // A read that fails ends this ask, and the next poll offers it again.
  let reading: Fiber.Fiber<Asked, unknown> | undefined
  // The poll waits until the loop has started or refused an ask, so a loop whose output is stuck holds only one.
  const poll = Effect.gen(function* () {
    const [row] = yield* heldAsks
    if (row && !reading) {
      const ack = yield* Deferred.make<undefined>()
      yield* offer({ kind: "ask", row, ack })
      yield* Deferred.await(ack)
    }
  })
  // Fix round 1, finding 6: a command with no terminal never reads a child's answer from its input.
  if (terminal.isTerminal) {
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(POLL), Effect.ignore(poll))))
  }
  const read = (row: Parked) =>
    Effect.tap(answer(terminal, printer, row, options), (ended) =>
      ended === "closed" ? offer({ kind: "line", line: null }) : Effect.void,
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          reading = undefined
        }),
      ),
    )
  const start = (row: Parked) =>
    Effect.suspend(() =>
      reading
        ? Effect.succeed(reading)
        : Effect.map(Effect.forkScoped(read(row)), (fiber) => {
            reading = fiber
            return fiber
          }),
    )
  // An ask already reading answers first, and the settle loop asks again once the subtree is quiet.
  const ask = (row: Parked) =>
    Effect.flatMap(start(row), (fiber) =>
      Effect.map(Fiber.await(fiber), (exit) => (exit._tag === "Success" ? exit.value : ("gone" as const))),
    )
  return {
    start: (row: Parked) => Effect.asVoid(start(row)),
    drop: Effect.suspend(() => (reading ? Fiber.interrupt(reading) : Effect.void)),
    settle: (threadId: string) => human.settle(threadId, ask),
  }
})
