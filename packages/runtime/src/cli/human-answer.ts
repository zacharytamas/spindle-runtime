import { Deferred, Effect, Fiber } from "effect"
import { openChatTerminal } from "#platform"
import { fail, type note, quietTree } from "#runtime/cli/shared.ts"
import { localWaits } from "#runtime/execution/blocking.ts"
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

// Review R10: the line is admitted only while the child still shows the session, due side, and position of the prompt,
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
          row.position === shown.position,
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

// The prompt shows again, for the child as it is now, until a typed line is admitted or the child no longer waits.
const answer = (terminal: Terminal, identify: typeof note, row: Parked, options: SendOptions) =>
  Effect.gen(function* () {
    let shown: Parked | undefined = row
    while (shown !== undefined) {
      yield* identify(promptLine(shown))
      const line = yield* terminal.readLine
      if (line === null) return "closed" as const
      if ((yield* sendAnswer(identify, shown, line, options)) !== "stale") return "answered" as const
      shown = yield* current(shown)
    }
    return "gone" as const
  })

type Terminal = { readonly readLine: Effect.Effect<string | null> }

// What spindle run and spindle send do: holding asks beside delivery from the moment the thread exists (review R1), and
// settle asks for each parked descendant of the quiet subtree before the command returns.
export const humanAnswers = Effect.fnUntraced(function* (db: string, identify: typeof note) {
  const supervisor = yield* ThreadSupervisor
  const terminal = yield* openChatTerminal
  const memory = db === ":memory:"
  const printed = new Set<string>()
  const once = (row: Parked, line: string) =>
    printed.has(row.id)
      ? Effect.void
      : Effect.andThen(
          Effect.sync(() => printed.add(row.id)),
          identify(line),
        )
  const ask = (row: Parked) => answer(terminal, identify, row, undefined)
  const holding = Effect.forever(
    Effect.gen(function* () {
      for (const row of yield* heldAsks) {
        if (terminal.isTerminal) yield* ask(row)
        else if (!memory) yield* once(row, instruction(row, db))
        else return yield* Effect.andThen(supervisor.abortAll(true), fail(memoryAbort(row), identify))
      }
      yield* Effect.sleep(POLL)
    }),
  )
  const settle = (threadId: string) =>
    Effect.gen(function* () {
      while (true) {
        yield* quietTree(supervisor, threadId)
        const rows = (yield* SubagentStore.use((store) => store.parkedHumans([threadId], false))).filter(
          (row) => row.id !== threadId,
        )
        if (!terminal.isTerminal) {
          for (const row of rows) yield* once(row, memory ? memoryEnd(row) : instruction(row, db))
          return
        }
        if (rows[0] === undefined || (yield* ask(rows[0])) === "closed") return
      }
    })
  return { holding, settle }
})

type AskEvent = { readonly kind: "ask"; readonly row: Parked } | { readonly kind: "line"; readonly line: null }

// spindle chat: a poll offers its loop an ask, which the loop starts only during a turn, so one reader takes each line.
// The ask prompts and reads until a line is admitted (review R10), and the end of input goes to the loop as its own. drop
// ends an ask that a new prompt of the loop replaces, and an answer already admitted runs on.
export const chatAsks = Effect.fnUntraced(function* (
  terminal: Terminal,
  identify: typeof note,
  offer: (event: AskEvent) => Effect.Effect<unknown>,
  options: SendOptions,
) {
  // A read that fails ends this ask, and the next poll offers it again.
  let reading: Fiber.Fiber<unknown, unknown> | undefined
  const poll = Effect.flatMap(heldAsks, ([row]) => (row && !reading ? offer({ kind: "ask", row }) : Effect.void))
  yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(POLL), Effect.ignore(poll))))
  const read = (row: Parked) =>
    Effect.flatMap(answer(terminal, identify, row, options), (ended) =>
      ended === "closed" ? offer({ kind: "line", line: null }) : Effect.void,
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          reading = undefined
        }),
      ),
    )
  return {
    start: (row: Parked) =>
      Effect.suspend(() =>
        reading
          ? Effect.void
          : Effect.map(Effect.forkScoped(read(row)), (fiber) => {
              reading = fiber
            }),
      ),
    drop: Effect.suspend(() => (reading ? Fiber.interrupt(reading) : Effect.void)),
  }
})
