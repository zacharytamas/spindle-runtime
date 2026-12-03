import { Effect, Fiber } from "effect"
import { openChatTerminal } from "#platform"
import { fail, type note, quietTree } from "#runtime/cli/shared.ts"
import { localWaits } from "#runtime/execution/blocking.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

// Ownership decision 5: a command asks for the answer of a descendant that awaits a human, because the default
// database is :memory: and no other terminal can reach it. The lines below are the decision's exact text.

export type Parked = Effect.Success<ReturnType<SubagentStore["Service"]["parkedHumans"]>>[number]

const POLL = "250 millis"

export const promptLine = (row: Parked) => `child ${row.id} (${row.relationship}) awaits a human:`
const instruction = (row: Parked, db: string) =>
  `child ${row.id} (${row.relationship}) awaits a human. Answer with: spindle send --db ${db} ${row.id} -m '<answer>'`
const memoryAbort = (row: Parked) =>
  `child ${row.id} awaits a human, and an in-memory thread cannot be answered from another process. Run with --db <file>.`
const memoryEnd = (row: Parked) => `child ${row.id} awaits a human. The in-memory thread ends with this command.`

// Review R1: the parked descendants under a wait of this process whose subtree has nothing else to run.
export const heldAsks = Effect.suspend(() => {
  const children = [...localWaits()]
  return children.length === 0 ? Effect.succeed([]) : SubagentStore.use((store) => store.parkedHumans(children, true))
})

// Review R10: the child as it is now, when it still awaits a human, and whether the prompt the human saw still shows it.
export const recheck = (shown: Parked) =>
  Effect.map(
    SubagentStore.use((store) => store.parkedHumans([shown.id], false)),
    (rows) => {
      const now = rows.find((row) => row.id === shown.id)
      const same = now?.session === shown.session && now.due === shown.due && now.position === shown.position
      return { now, same }
    },
  )

// Rule 22 of the perspective: a human answer is a send from the child's human side, so send stores it as user for a
// human side B and as assistant for a human side A.
export const sendAnswer = (
  identify: typeof note,
  id: string,
  line: string,
  options?: Parameters<ThreadSupervisor["Service"]["send"]>[2],
) =>
  ThreadSupervisor.use((supervisor) => supervisor.send(id, line, options)).pipe(
    Effect.asVoid,
    Effect.catch((error) => identify(`the answer to child ${id} was not sent: ${describeCause(error)}`)),
  )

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
  // Review R10: the prompt shows again until a line answers the child as the prompt showed it.
  const ask = (row: Parked) =>
    Effect.gen(function* () {
      let shown = row
      while (true) {
        yield* identify(promptLine(shown))
        const line = yield* terminal.readLine
        if (line === null) return "closed" as const
        const { now, same } = yield* recheck(shown)
        if (now === undefined) return "gone" as const
        if (same) return yield* Effect.as(sendAnswer(identify, shown.id, line), "sent" as const)
        shown = now
      }
    })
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

type SendOptions = Parameters<ThreadSupervisor["Service"]["send"]>[2]
type AskEvent = { readonly kind: "ask"; readonly row: Parked } | { readonly kind: "line"; readonly line: null }

// spindle chat: a poll offers its loop an ask, which the loop starts only during a turn, so one reader takes each line.
// The ask prompts, reads one line, and sends it once it still answers the child as shown (review R10). The end of input
// goes to the loop as its own. drop ends an ask that a new prompt of the loop replaces.
export const chatAsks = Effect.fnUntraced(function* (
  terminal: { readonly readLine: Effect.Effect<string | null> },
  identify: typeof note,
  offer: (event: AskEvent) => Effect.Effect<unknown>,
  options: SendOptions,
) {
  // A read that fails ends this ask, and the next poll offers it again.
  let reading: Fiber.Fiber<unknown, unknown> | undefined
  const poll = Effect.flatMap(heldAsks, ([row]) => (row && !reading ? offer({ kind: "ask", row }) : Effect.void))
  yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(POLL), Effect.ignore(poll))))
  const read = (row: Parked) =>
    Effect.gen(function* () {
      let shown = row
      while (true) {
        yield* identify(promptLine(shown))
        const line = yield* terminal.readLine
        if (line === null) return yield* offer({ kind: "line", line: null })
        const { now, same } = yield* recheck(shown)
        if (now === undefined) return
        if (same) return yield* Effect.forkScoped(sendAnswer(identify, shown.id, line, options))
        shown = now
      }
    }).pipe(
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
