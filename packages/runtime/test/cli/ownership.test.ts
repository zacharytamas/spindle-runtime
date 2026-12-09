import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { PlatformLive } from "#platform"
import {
  entries,
  exists,
  lines,
  probe,
  queueFixtureArgs as project,
  query,
  setup,
  spawn,
  spindle,
  stored,
  threadIn,
  touch,
  until,
  whileFrozen,
} from "#runtime/test/cli/processes.ts"
import type { Child } from "#runtime/test/cli/processes.ts"

const DAY_MS = 24 * 60 * 60 * 1000
const handlerFixture = ["--dir", new URL("../../../conformance/fixtures/handlers-crash", import.meta.url).pathname]

const call = (name: string, args: Record<string, unknown>) => `call:${JSON.stringify([{ name, arguments: args }])}`

// The lines that spindle recover prints on standard output.
const wouldRecover = (thread: string, pid: number) =>
  `thread ${thread} is running in process ${pid}, which is alive. Nothing changed. Run again with --force to settle the thread as failed (execution_lost).`
const recovered = (thread: string, pid: number) =>
  `thread ${thread} was running in process ${pid}. Settled it as failed (execution_lost). That process can write nothing more to the thread.`
const notRunning = (thread: string, status: string) => `thread ${thread} is not running (${status}). Nothing changed.`

// The last line that a process prints on standard error when it finds that its thread was taken from it.
const lostThread = (thread: string) =>
  `spindle: lost thread ${thread}: another process recovered it by force, so this process stopped working on it`

const status = (gate: string, db: string, thread: string, clockShiftMs?: number) =>
  Effect.gen(function* () {
    const child = yield* spindle(
      gate,
      ["status", thread, "--db", db],
      clockShiftMs === undefined ? {} : { clockShiftMs },
    )
    return { exit: yield* child.exit, out: child.out }
  })

const takeFromLiveProcess = (gate: string, db: string, thread: string) =>
  Effect.gen(function* () {
    const recover = yield* spindle(gate, ["recover", thread, "--force", "--db", db])
    expect(yield* recover.exit).toBe(0)
    const after = yield* status(gate, db, thread)
    expect(after.out[0]).toMatch(/^failed execution_lost since /u)
  })

describe("spindle ownership across processes", () => {
  it.live("recover names a missing thread in one line", () =>
    Effect.gen(function* () {
      const { gate, db } = yield* setup
      const child = yield* spindle(gate, ["recover", "absent", "--db", db])
      expect([yield* child.exit, child.out, child.err]).toStrictEqual([1, [], [`spindle: no thread absent in ${db}`]])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.live(
    "a status read settles a thread whose process was killed as lost at once, even with a clock that is a day behind",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        yield* touch(at("hold-model"))
        const lost = yield* spindle(gate, ["run", "assistant", "-m", "first", ...project, "--db", db])
        const thread = yield* threadIn(lost)
        yield* until(
          "the process to enter the model",
          Effect.map(entries(gate), (names) => names.some((name) => name.startsWith("model-entered-"))),
        )
        yield* lost.signal("SIGKILL")
        yield* lost.exit
        const read = yield* status(gate, db, thread, -DAY_MS)
        expect([read.exit, read.out]).toStrictEqual([
          0,
          [expect.stringMatching(/^failed execution_lost since /u), "queued 0"],
        ])
        yield* touch(at("release-model"))
        const again = yield* spindle(gate, ["send", thread, "-m", "again", ...project, "--db", db])
        expect([yield* again.exit, again.out]).toStrictEqual([0, ["ack: first | again"]])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "recover without force settles a thread whose process is gone",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        yield* touch(at("hold-model"))
        const lost = yield* spindle(gate, ["run", "assistant", "-m", "first", ...project, "--db", db])
        const thread = yield* threadIn(lost)
        yield* until(
          "the process to enter the model",
          Effect.map(entries(gate), (names) => names.some((name) => name.startsWith("model-entered-"))),
        )
        yield* lost.signal("SIGKILL")
        yield* lost.exit
        const read = yield* spindle(gate, ["recover", thread, "--db", db])
        expect([yield* read.exit, read.out]).toStrictEqual([
          0,
          [
            `thread ${thread} was running in process ${lost.pid}, which is gone. Settled it as failed (execution_lost).`,
          ],
        ])
        yield* touch(at("release-model"))
        const again = yield* spindle(gate, ["send", thread, "-m", "again", ...project, "--db", db])
        expect([yield* again.exit, again.out]).toStrictEqual([0, ["ack: first | again"]])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a status read with a clock that is a day ahead reports running for a holder that is alive and for one it may not signal",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        yield* touch(at("hold-model"))
        const run = yield* spindle(gate, ["run", "assistant", "-m", "first", ...project, "--db", db])
        const thread = yield* threadIn(run)
        yield* until(
          "the process to enter the model",
          Effect.map(entries(gate), (names) => names.some((name) => name.startsWith("model-entered-"))),
        )
        const alive = yield* status(gate, db, thread, DAY_MS)
        // Process 1 belongs to the system, so a probe of it from a test gets a permission error or finds it alive.
        yield* query(db, "UPDATE holders SET pid = 1")
        const foreign = yield* status(gate, db, thread, DAY_MS)
        expect([alive.out.slice(0, 2), foreign.out.slice(0, 2)]).toStrictEqual([
          [expect.stringMatching(/^running none since /u), `held by process ${run.pid}`],
          [expect.stringMatching(/^running none since /u), "held by process 1"],
        ])
        yield* touch(at("release-model"))
        expect([yield* run.exit, run.out]).toStrictEqual([0, ["ack: first"]])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "spindle recover names the live holder and changes nothing without --force, and settles the thread as lost with it",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const run = yield* spindle(gate, [
          "run",
          "assistant",
          "-m",
          call("hold", { name: "a" }),
          ...project,
          "--db",
          db,
        ])
        const thread = yield* threadIn(run)
        yield* until("the tool to start", exists(at("tool-entered-a")))
        const before = yield* stored(db, thread)
        expect(before.status).toStrictEqual(["running", null])
        const dry = yield* spindle(gate, ["recover", thread, "--db", db])
        expect([yield* dry.exit, dry.out]).toStrictEqual([0, [wouldRecover(thread, run.pid)]])
        expect(yield* stored(db, thread)).toStrictEqual(before)
        const forced = yield* spindle(gate, ["recover", thread, "--force", "--db", db])
        expect([yield* forced.exit, forced.out]).toStrictEqual([0, [recovered(thread, run.pid)]])
        const after = yield* stored(db, thread)
        expect([after.status, after.flow, after.messages.map((message) => message[0])]).toStrictEqual([
          ["failed", "execution_lost"],
          null,
          ["user", "assistant", "tool"],
        ])
        const again = yield* spindle(gate, ["recover", thread, "--force", "--db", db])
        expect([yield* again.exit, again.out]).toStrictEqual([0, [notRunning(thread, "failed execution_lost")]])
        yield* touch(at("release-a"))
        yield* run.exit
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "spindle recover changes nothing on a thread that is not running, with or without --force, and says so",
    () =>
      Effect.gen(function* () {
        const { gate, db } = yield* setup
        const first = yield* spindle(gate, ["run", "assistant", "-m", "setup", ...project, "--db", db])
        expect(yield* first.exit).toBe(0)
        const thread = yield* threadIn(first)
        const before = yield* stored(db, thread)
        for (const flags of [[], ["--force"]]) {
          const recover = yield* spindle(gate, ["recover", thread, ...flags, "--db", db])
          expect([yield* recover.exit, recover.out]).toStrictEqual([0, [notRunning(thread, "idle stop_on_response")]])
        }
        expect(yield* stored(db, thread)).toStrictEqual(before)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a frozen process whose thread was recovered by force writes nothing once it resumes, says that it lost the thread, and fails",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const old = yield* spindle(gate, [
          "run",
          "assistant",
          "-m",
          call("late", { name: "l" }),
          ...project,
          "--db",
          db,
        ])
        const thread = yield* threadIn(old)
        yield* until("the tool to start", exists(at("tool-entered-l")))
        const before = yield* whileFrozen(
          old,
          Effect.gen(function* () {
            yield* takeFromLiveProcess(gate, db, thread)
            const successor = yield* spindle(gate, ["send", thread, "-m", "second", ...project, "--db", db])
            expect([yield* successor.exit, successor.out]).toStrictEqual([0, ["ack: second"]])
            const snapshot = yield* stored(db, thread)
            yield* touch(at("release-l"))
            return snapshot
          }),
        )
        const code = yield* old.exit
        const outcomes = (yield* exists(at("late-l.log"))) ? yield* lines(at("late-l.log")) : []
        const refused = (write: string) => expect.stringMatching(new RegExp(`^${write} refused [A-Z][A-Za-z]+$`, "u"))
        // The process stops when it sees that it lost the thread, which can be before the tool has tried every write.
        // So each write it did try must have been refused. Scenario O01 checks all six in one process.
        const writes = ["setValue", "queueMessage", "injectMessage", "updateMessage", "deleteMessage", "terminate"]
        expect({
          outcomes,
          stored: yield* stored(db, thread),
          failed: code !== 0,
          lastLine: old.err.at(-1),
          reportedAnOutcome: old.err.filter((line) => /^spindle: (?:idle|failed) \(/u.test(line)),
        }).toStrictEqual({
          outcomes: writes.slice(0, outcomes.length).map(refused),
          stored: before,
          failed: true,
          lastLine: lostThread(thread),
          reportedAnOutcome: [],
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a process killed in the middle of a drain leaves each queued entry once, in the queue or in the history",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        yield* touch(at("hold-model"))
        const run = yield* spindle(gate, ["run", "assistant", "-m", "first", ...project, "--db", db])
        const thread = yield* threadIn(run)
        yield* until(
          "the process to enter the model",
          Effect.map(entries(gate), (names) => names.some((name) => name.startsWith("model-entered-"))),
        )
        const queue = (args: readonly string[]) =>
          Effect.gen(function* () {
            const child = yield* spawn(gate, probe, [...args, "--thread", thread, ...project, "--db", db])
            expect(yield* child.exit).toBe(0)
          })
        yield* queue(["queue-message", "--role", "user", "--content", "M1"])
        yield* queue(["queue-tool", "--tool", "hold", "--args", JSON.stringify({ name: "k" })])
        yield* queue(["queue-tool", "--tool", "echo", "--args", JSON.stringify({ text: "durable" })])
        yield* queue(["queue-message", "--role", "user", "--content", "M2"])
        yield* touch(at("release-model"))
        yield* until("the queued tool to start", exists(at("tool-entered-k")))
        yield* run.signal("SIGKILL")
        yield* run.exit
        const cut = yield* stored(db, thread)
        expect([cut.messages, cut.queue.map((entry) => entry[0])]).toStrictEqual([
          [
            ["user", "first"],
            ["assistant", "ack: first"],
            ["user", "M1"],
            ["assistant", null],
          ],
          ["tool", "message"],
        ])
        expect(String(cut.queue[1]?.[1])).toContain("M2")
        const read = (child: { readonly out: readonly string[] }) => child.out[0] ?? ""
        yield* until(
          "an observer to settle the run as lost",
          Effect.gen(function* () {
            const child = yield* spindle(gate, ["status", thread, "--db", db])
            yield* child.exit
            return read(child).startsWith("failed execution_lost")
          }),
        )
        const after = yield* spindle(gate, ["send", thread, "-m", "after", ...project, "--db", db])
        expect([yield* after.exit, after.out]).toStrictEqual([
          0,
          ['[tool call] echo {"text":"durable"}', "[tool result] echo success: durable", "ack: M2 | after"],
        ])
        const end = yield* stored(db, thread)
        expect([end.messages, end.queue]).toStrictEqual([
          [
            ["user", "first"],
            ["assistant", "ack: first"],
            ["user", "M1"],
            ["assistant", null],
            ["tool", "error"],
            ["assistant", null],
            ["tool", "success"],
            ["user", "M2"],
            ["user", "after"],
            ["assistant", "ack: M2 | after"],
          ],
          [],
        ])
        expect(yield* lines(at("tool-log"))).toStrictEqual(["k", "echo durable"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a send that waits behind a run in another process fails when a third process terminates the thread",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const run = yield* spindle(gate, [
          "run",
          "assistant",
          "-m",
          call("hold", { name: "t", watch: true }),
          ...project,
          "--db",
          db,
        ])
        const thread = yield* threadIn(run)
        yield* until("the tool to start", exists(at("tool-entered-t")))
        const waiting: Child = yield* spindle(gate, ["send", thread, "-m", "waiting", ...project, "--db", db])
        yield* until(
          "the send to queue",
          Effect.sync(() => waiting.err.some((line) => line.includes("waits in its queue"))),
        )
        const terminate = yield* spawn(gate, probe, ["terminate", "--thread", thread, ...project, "--db", db])
        expect(yield* terminate.exit).toBe(0)
        expect([yield* waiting.exit, waiting.err.at(-1)]).toStrictEqual([
          1,
          `spindle: thread ${thread} is terminated, so it takes no new message, queued work, or execution`,
        ])
        expect(waiting.out).toStrictEqual([])
        yield* run.exit
        expect((yield* stored(db, thread)).messages.map((message) => message[0])).toStrictEqual([
          "user",
          "assistant",
          "tool",
        ])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "rules 20, §3: killing a process during a handler invocation settles execution_lost and never redelivers the lost message",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        yield* touch(at("hold-first"))
        const run = yield* spindle(gate, ["run", "relay", "-m", "first", ...handlerFixture, "--db", db])
        const thread = yield* threadIn(run)
        yield* Effect.raceFirst(
          until("the handler to start", exists(at("handler-entered-first"))),
          Effect.flatMap(run.exit, (code) =>
            Effect.die(new Error(`spindle run exited (${code}) before entering handler: ${run.err.join(" | ")}`)),
          ),
        )
        const queueSecond = yield* spawn(gate, probe, [
          "queue-message",
          "--role",
          "user",
          "--content",
          "second",
          "--thread",
          thread,
          ...handlerFixture,
          "--db",
          db,
        ])
        expect(yield* queueSecond.exit).toBe(0)
        yield* run.signal("SIGKILL")
        yield* run.exit

        const afterKill = yield* status(gate, db, thread)
        expect([afterKill.exit, afterKill.out]).toStrictEqual([
          0,
          [expect.stringMatching(/^failed execution_lost since /u), "queued 1"],
        ])
        const [row] = yield* query(db, "SELECT side_a_delivered_seq FROM threads WHERE id = ?", [thread])
        expect(Number(row?.side_a_delivered_seq)).toBeGreaterThan(0)

        const after = yield* spindle(gate, ["send", thread, "-m", "third", ...handlerFixture, "--db", db])
        expect(yield* after.exit).toBe(0)
        expect(yield* lines(at("handler-log"))).toStrictEqual(["first", "second", "third"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "rule 53: SIGKILL during invokeTool at rest settles execution_lost without replaying the tool and preserves queued work",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const created = yield* spawn(gate, probe, ["create", "--agent", "assistant", ...project, "--db", db])
        expect(yield* created.exit).toBe(0)
        const thread = created.out.find((line) => line.startsWith("thread "))?.slice("thread ".length) ?? ""
        expect(thread).not.toBe("")

        const direct = yield* spawn(gate, probe, [
          "invoke-tool",
          "--thread",
          thread,
          "--tool",
          "hold",
          "--args",
          JSON.stringify({ name: "direct-kill" }),
          ...project,
          "--db",
          db,
        ])
        yield* Effect.raceFirst(
          until("the direct tool to start", exists(at("tool-entered-direct-kill"))),
          Effect.flatMap(direct.exit, (code) =>
            Effect.die(
              new Error(
                `invoke-tool exited (${code}) before entering tool: ${[...direct.out, ...direct.err].join(" | ")}`,
              ),
            ),
          ),
        )
        const queued = yield* spawn(gate, probe, [
          "queue-message",
          "--thread",
          thread,
          "--role",
          "user",
          "--content",
          "queued-during-direct",
          ...project,
          "--db",
          db,
        ])
        expect(yield* queued.exit).toBe(0)

        yield* direct.signal("SIGKILL")
        yield* direct.exit

        const afterKill = yield* status(gate, db, thread)
        expect([afterKill.exit, afterKill.out]).toStrictEqual([
          0,
          [expect.stringMatching(/^failed execution_lost since /u), "queued 1"],
        ])

        const after = yield* spindle(gate, ["send", thread, "-m", "next", ...project, "--db", db])
        expect([yield* after.exit, after.out]).toStrictEqual([0, ["ack: queued-during-direct | next"]])
        // The lost direct tool ran once and was never replayed.
        expect(yield* lines(at("tool-log"))).toStrictEqual(["direct-kill"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "rule 60: SIGKILL during runAgent after consumeQueued settles execution_lost without replaying the target agent",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const first = yield* spindle(gate, ["run", "assistant", "-m", "seed", ...project, "--db", db])
        expect(yield* first.exit).toBe(0)
        const thread = yield* threadIn(first)

        yield* touch(at("hold-model"))
        const triggered = yield* spawn(gate, probe, [
          "run-agent",
          "--thread",
          thread,
          "--agent",
          "secondary",
          ...project,
          "--db",
          db,
        ])
        yield* Effect.raceFirst(
          until(
            "runAgent target model to start",
            Effect.map(entries(gate), (names) => names.some((name) => name.startsWith("model-entered-"))),
          ),
          Effect.flatMap(triggered.exit, (code) =>
            Effect.die(
              new Error(
                `run-agent exited (${code}) before entering model: ${[...triggered.out, ...triggered.err].join(" | ")}`,
              ),
            ),
          ),
        )
        yield* triggered.signal("SIGKILL")
        yield* triggered.exit

        const afterKill = yield* status(gate, db, thread)
        expect([afterKill.exit, afterKill.out]).toStrictEqual([
          0,
          [expect.stringMatching(/^failed execution_lost since /u), "queued 0"],
        ])

        yield* touch(at("release-model"))
        const after = yield* spindle(gate, ["send", thread, "-m", "after-kill", ...project, "--db", db])
        expect([yield* after.exit, after.out]).toStrictEqual([0, ["ack: after-kill"]])
        const replies = yield* query(
          db,
          "SELECT content, prompt FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY seq",
          [thread],
        )
        expect(replies.map((r) => [r.content, r.prompt])).toStrictEqual([
          ["ack: seed", "assistant"],
          ["ack: after-kill", "assistant"],
        ])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "rule 60: SIGKILL before runAgent consumeQueued leaves the agent entry pending for the next trigger",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const run = yield* spindle(gate, [
          "run",
          "assistant",
          "-m",
          call("hold", { name: "pre-agent-kill" }),
          ...project,
          "--db",
          db,
        ])
        const thread = yield* threadIn(run)
        yield* until("the tool to start", exists(at("tool-entered-pre-agent-kill")))

        const queued = yield* spawn(gate, probe, [
          "run-agent",
          "--thread",
          thread,
          "--agent",
          "secondary",
          ...project,
          "--db",
          db,
        ])
        expect(yield* queued.exit).toBe(0)

        yield* run.signal("SIGKILL")
        yield* run.exit

        const afterKill = yield* status(gate, db, thread)
        expect([afterKill.exit, afterKill.out]).toStrictEqual([
          0,
          [expect.stringMatching(/^failed execution_lost since /u), "queued 1"],
        ])
        const pending = yield* query(db, "SELECT kind FROM queue WHERE thread_id = ? AND disposition = 'pending'", [
          thread,
        ])
        expect(pending).toEqual([{ kind: "agent" }])

        const after = yield* spindle(gate, ["send", thread, "-m", "wake-secondary", ...project, "--db", db])
        expect(yield* after.exit).toBe(0)
        const replies = yield* query(
          db,
          "SELECT content, prompt FROM messages WHERE thread_id = ? AND role = 'assistant' AND content IS NOT NULL ORDER BY seq",
          [thread],
        )
        expect(replies.at(-1)).toEqual({ content: "ack: wake-secondary", prompt: "secondary" })
        const [row] = yield* query(db, "SELECT agent_id FROM threads WHERE id = ?", [thread])
        expect(row?.agent_id).toBe("assistant")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )
})

// M1c-4 rule 1: an entry marked failed_delivery is listed by status and removed only by an operator who names it.
describe("spindle and a queue entry that could not be delivered", () => {
  const queuedAt = 1_700_000_000_000_000
  const at = `2023-11-14T22:13:20.000Z (${queuedAt})`
  // A thread at rest with two failed entries whose bytes no decoder reads, one of them with a terminal control code.
  const withFailedEntries = Effect.gen(function* () {
    const { gate, db } = yield* setup
    const first = yield* spindle(gate, ["run", "assistant", "-m", "setup", ...project, "--db", db])
    expect(yield* first.exit).toBe(0)
    const thread = yield* threadIn(first)
    const failed = (kind: string, payload: string) =>
      Effect.map(
        query(
          db,
          "INSERT INTO queue (thread_id, kind, payload, queued_at, disposition) VALUES (?, ?, ?, ?, 'failed_delivery') RETURNING seq",
          [thread, kind, payload, queuedAt],
        ),
        (rows) => Number(rows[0]?.seq),
      )
    const message = yield* failed("message", "private words \u001B[2J")
    const tool = yield* failed("tool", "{not json")
    return { gate, db, thread, message, tool }
  })

  it.live(
    "status prints one line for each failed delivery after the queued line, and never its payload",
    () =>
      Effect.gen(function* () {
        const { gate, db, thread, message, tool } = yield* withFailedEntries
        const read = yield* status(gate, db, thread)
        expect([read.exit, read.out]).toStrictEqual([
          0,
          [
            expect.stringMatching(/^idle stop_on_response since /u),
            "queued 0",
            `failed delivery ${message} message queued ${at}`,
            `failed delivery ${tool} tool queued ${at}`,
          ],
        ])
        expect(read.out.join("\n")).not.toMatch(/private words|not json/u)
        expect(read.out.join("\n").includes(String.fromCodePoint(27))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "recover --discard-failed removes the one entry it names and changes nothing else",
    () =>
      Effect.gen(function* () {
        const { gate, db, thread, message, tool } = yield* withFailedEntries
        const before = yield* stored(db, thread)
        const discard = yield* spindle(gate, ["recover", thread, "--discard-failed", String(message), "--db", db])
        expect([yield* discard.exit, discard.out, discard.err]).toStrictEqual([
          0,
          [`thread ${thread}: removed failed delivery ${message} (message). Nothing else changed.`],
          [],
        ])
        expect(yield* stored(db, thread)).toStrictEqual({ ...before, queue: [["tool", "{not json"]] })
        const remaining = yield* query(db, "SELECT seq, disposition FROM queue WHERE thread_id = ?", [thread])
        expect(remaining).toEqual([{ seq: tool, disposition: "failed_delivery" }])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "recover --discard-failed refuses a pending entry and any entry of a terminated thread, and changes nothing",
    () =>
      Effect.gen(function* () {
        const { gate, db, thread, message } = yield* withFailedEntries
        const [pending] = yield* query(
          db,
          "INSERT INTO queue (thread_id, kind, payload, queued_at) VALUES (?, 'message', ?, ?) RETURNING seq",
          [thread, JSON.stringify({ role: "user", content: "waiting" }), queuedAt],
        )
        const before = yield* stored(db, thread)
        const notFailed = yield* spindle(gate, [
          "recover",
          thread,
          "--discard-failed",
          String(pending?.seq),
          "--db",
          db,
        ])
        expect([yield* notFailed.exit, notFailed.out, notFailed.err]).toStrictEqual([
          1,
          [],
          [`spindle: thread ${thread} has no failed delivery ${pending?.seq}`],
        ])
        expect(yield* stored(db, thread)).toStrictEqual(before)
        yield* query(db, "UPDATE threads SET terminated_at = ? WHERE id = ?", [queuedAt, thread])
        const terminated = yield* stored(db, thread)
        const kept = yield* spindle(gate, ["recover", thread, "--discard-failed", String(message), "--db", db])
        expect([yield* kept.exit, kept.out, kept.err]).toStrictEqual([
          1,
          [],
          [`spindle: thread ${thread} is terminated, so its queue is kept`],
        ])
        expect(yield* stored(db, thread)).toStrictEqual(terminated)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )
})

describe("spindle status and recover on an in-memory database", () => {
  // Audit finding 14: :memory: names SQLite's in-memory database, never a file in the working directory.
  it.live(
    "status and recover with --db :memory: create no file",
    () =>
      Effect.gen(function* () {
        const { gate, at } = yield* setup
        const fs = yield* FileSystem.FileSystem
        const cwd = at("empty")
        yield* fs.makeDirectory(cwd)
        const results = []
        for (const command of ["status", "recover"]) {
          const child = yield* spindle(gate, [command, "missing", "--db", ":memory:"], { cwd })
          results.push({ exit: yield* child.exit, err: child.err })
        }
        expect({ results, files: yield* fs.readDirectory(cwd) }).toStrictEqual({
          results: [
            { exit: 1, err: ["spindle: no thread missing in :memory:"] },
            { exit: 1, err: ["spindle: no thread missing in :memory:"] },
          ],
          files: [],
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000,
  )
})
