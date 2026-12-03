import { Effect } from "effect"
import { openChatTerminal } from "#platform"
import { fail, type note, quietTree } from "#runtime/cli/shared.ts"
import { localWaits } from "#runtime/execution/blocking.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

// Ownership decision 5: a command asks for the answer of a descendant that awaits a human, because the default
// database is :memory: and no other terminal can reach it. The lines below are the decision's exact text.

export type Parked = Effect.Success<ReturnType<RunStore["Service"]["parkedHumans"]>>[number]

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
  return children.length === 0 ? Effect.succeed([]) : RunStore.use((store) => store.parkedHumans(children, true))
})

// Review R10: the child as it is now, when it still awaits a human, and whether the prompt the human saw still shows it.
export const recheck = (shown: Parked) =>
  Effect.map(
    RunStore.use((store) => store.parkedHumans([shown.id], false)),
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
        const rows = (yield* RunStore.use((store) => store.parkedHumans([threadId], false))).filter(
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
