import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive, processAlive, SqliteLive } from "#platform"
import { CLOSING } from "#runtime/execution/run-status.ts"
import {
  call,
  callLine,
  chat,
  fixture,
  linesOf,
  messagesOf,
  note,
  printed,
  prompt,
  queuedIn,
  requesters,
  runStatusIn,
  shell,
  spindleWith,
  threadOf,
} from "#runtime/test/cli/chat-process.ts"
import {
  exists,
  lines,
  probe,
  queueFixtureArgs as project,
  query,
  setup,
  spawn,
  touch,
  until,
} from "#runtime/test/cli/processes.ts"
import { sealedAt } from "#runtime/test/store/env-rows.ts"

// A chat shares its thread with other processes, its database with other writers, and its output with whatever
// reads it. Each test below makes one of them misbehave while the chat is at a known point.
const queue = fixture("queue")
const dir = ["--dir", queue]

const toolRows = (db: string, thread: string) =>
  Effect.map(
    query(db, "SELECT tool_status, content FROM messages WHERE thread_id = ? AND role = 'tool' ORDER BY seq", [thread]),
    (rows) => rows.map((row) => [row.tool_status, row.content]),
  )

describe("spindle chat beside other processes", () => {
  it.live(
    "resumed chat masks the previous and rotated thread secret in a remote model reply",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const made = yield* spindleWith(gate, ["run", "assistant", "-m", "setup", ...dir, "--db", db])
        expect(yield* made.exit).toBe(0)
        const thread = yield* threadOf(made)
        const previous = "synthetic-previous-token"
        const current = "synthetic-current-token"
        yield* query(db, "INSERT INTO thread_env (thread_id, name, sealed, type) VALUES (?, 'TOKEN', ?, 'secret')", [
          thread,
          sealedAt(thread, "TOKEN", previous),
        ])
        const session = yield* chat(gate, ["assistant", ...dir, "--db", db, "--thread", thread])
        yield* prompt(session, 1)
        yield* query(db, "UPDATE thread_env SET sealed = ? WHERE thread_id = ? AND name = 'TOKEN'", [
          sealedAt(thread, "TOKEN", current),
          thread,
        ])
        const content = `remote ${previous} ${current}`
        const script = at("remote.json")
        yield* (yield* FileSystem.FileSystem).writeFileString(
          script,
          JSON.stringify({ responses: [{ text: content }] }),
        )
        const other = yield* spindleWith(gate, [
          "send",
          thread,
          "-m",
          "remote reply",
          ...dir,
          "--db",
          db,
          "--script",
          script,
        ])
        expect(yield* other.exit).toBe(0)
        expect(yield* messagesOf(db, thread)).toContainEqual(["assistant", content])
        yield* session.type("continue\n")
        yield* session.end
        expect(yield* session.exit).toBe(0)
        expect(session.out()).toContain("remote [redacted] [redacted]")
        expect(session.out()).not.toContain(previous)
        expect(session.out()).not.toContain(current)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "termination at the prompt is reported on the next input or interrupt",
    () =>
      Effect.gen(function* () {
        const { gate, db } = yield* setup
        for (const action of ["eof", "interrupt", "message", "blank"]) {
          const session = yield* chat(gate, ["assistant", ...dir, "--db", db])
          yield* prompt(session, 1)
          const thread = yield* threadOf(session)
          const terminator = yield* spawn(gate, probe, ["terminate", "--thread", thread, ...project, "--db", db])
          expect(yield* terminator.exit).toBe(0)
          if (action === "interrupt") {
            yield* session.signal("SIGINT")
          } else if (action === "eof") {
            yield* session.end
          } else {
            yield* session.type(action === "blank" ? "\n" : "hello\n")
          }
          expect(yield* session.exit).toBe(1)
          expect(linesOf(session.err())).toStrictEqual([note.thread(thread), note.terminated(thread)])
          expect(yield* queuedIn(db, thread)).toStrictEqual([])
        }
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "external termination during our run exits before another prompt",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const session = yield* chat(gate, ["assistant", ...dir, "--db", db])
        yield* session.type(`${call("hold", { name: "busy" })}\n`)
        yield* until("the tool to start", exists(at("tool-entered-busy")))
        const thread = yield* threadOf(session)
        const terminator = yield* spawn(gate, probe, ["terminate", "--thread", thread, ...project, "--db", db])
        expect(yield* terminator.exit).toBe(0)
        yield* until(
          "termination or a new prompt",
          Effect.sync(() => session.err().includes(note.terminated(thread)) || session.out().endsWith("> ")),
        )
        expect(session.out()).not.toMatch(/\n> $/u)
        expect(yield* session.exit).toBe(1)
        expect(linesOf(session.err())).toStrictEqual([note.thread(thread), note.terminated(thread)])
        expect(yield* toolRows(db, thread)).toStrictEqual([["error", CLOSING.terminated]])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a write failure after admission reports that the line was sent",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const session = yield* chat(gate, ["assistant", ...dir, "--db", db], { busyTimeoutMs: 200 })
        const line = call("hold", { name: "locked" })
        yield* session.type(`${line}\n`)
        yield* until("the tool to start", exists(at("tool-entered-locked")))
        const thread = yield* threadOf(session)
        const sql = yield* Effect.provide(SqlClient, yield* Layer.build(Layer.fresh(SqliteLive({ filename: db }))))
        yield* sql.unsafe("BEGIN IMMEDIATE")
        yield* touch(at("release-locked"))
        yield* prompt(session, 2)
        expect(yield* messagesOf(db, thread)).toContainEqual(["user", line])
        expect(yield* toolRows(db, thread)).toStrictEqual([])
        yield* sql.unsafe("COMMIT")
        expect(yield* lines(at("tool-log"))).toStrictEqual(["locked"])
        expect(session.err()).toContain("spindle: the line was sent, but the run could not finish: ")
        expect(session.err()).not.toContain(note.notSent)
        yield* session.end
        expect(yield* session.exit).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a message that spindle send delivers during the chat's run prints as elsewhere, and only the chat calls the model (O7, F22)",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const session = yield* chat(gate, ["assistant", ...dir, "--db", db])
        const line = call("hold", { name: "a" })
        yield* session.type(`${line}\n`)
        yield* until("the tool to start", exists(at("tool-entered-a")))
        const thread = yield* threadOf(session)
        const other = yield* spindleWith(gate, ["send", thread, "-m", "beta", ...dir, "--db", db])
        yield* until(
          "the other process to queue its message",
          Effect.sync(() => other.err().includes("so the message waits in its queue")),
        )
        expect(yield* requesters(gate)).toStrictEqual([session.pid])
        yield* touch(at("release-a"))
        yield* prompt(session, 2)
        expect(yield* other.exit).toBe(0)
        expect(linesOf(session.out())).toStrictEqual([
          `> ${line}`,
          callLine("hold", { name: "a" }),
          "[tool result] hold ok: released a, aborted false",
          "[elsewhere] beta",
          "ack: beta",
        ])
        expect(yield* requesters(gate)).toStrictEqual([session.pid, session.pid])
        expect(yield* messagesOf(db, thread)).toStrictEqual([
          ["user", line],
          ["assistant", null],
          ["tool", "success"],
          ["user", "beta"],
          ["assistant", "ack: beta"],
        ])
        yield* session.end
        expect(yield* session.exit).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a run that another process made while the chat sat at the prompt prints with the next line, and nothing prints before (O7, F23)",
    () =>
      Effect.gen(function* () {
        const { gate, db } = yield* setup
        const session = yield* chat(gate, ["assistant", ...dir, "--db", db])
        yield* session.type("one\n")
        yield* prompt(session, 2)
        const thread = yield* threadOf(session)
        const atPrompt = session.out()
        const other = yield* spindleWith(gate, ["send", thread, "-m", "beta", ...dir, "--db", db])
        expect(yield* other.exit).toBe(0)
        expect(linesOf(other.out())).toStrictEqual(["ack: beta"])
        expect(session.out()).toBe(atPrompt)
        yield* session.type("gamma\n")
        yield* prompt(session, 3)
        yield* session.end
        expect(yield* session.exit).toBe(0)
        expect(linesOf(session.out())).toStrictEqual([
          "> one",
          "ack: one",
          "> gamma",
          "[elsewhere] beta",
          "ack: beta",
          "ack: gamma",
          "> ",
        ])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a chat started on a thread that another process runs says so, queues its line, and prints the reply that process made (O2, O11, F03)",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const holder = yield* spindleWith(gate, [
          "run",
          "assistant",
          "-m",
          call("hold", { name: "a" }),
          ...dir,
          "--db",
          db,
        ])
        const thread = yield* threadOf(holder)
        yield* until("the tool to start", exists(at("tool-entered-a")))
        const session = yield* chat(gate, ["assistant", "--thread", thread, ...dir, "--db", db])
        yield* prompt(session, 1)
        expect(linesOf(session.err())).toStrictEqual([note.thread(thread), note.heldAtStart(holder.pid)])
        yield* session.type("beta\n")
        yield* printed("that says why the line waits", session.err, note.behindProcess(thread, holder.pid))
        expect(yield* queuedIn(db, thread)).toHaveLength(1)
        expect(yield* requesters(gate)).toStrictEqual([holder.pid])
        yield* touch(at("release-a"))
        yield* prompt(session, 2)
        expect(yield* holder.exit).toBe(0)
        // The holder took the queued line into its own run, so the chat made no request of its own.
        expect(yield* requesters(gate)).toStrictEqual([holder.pid, holder.pid])
        expect(linesOf(session.out())).toStrictEqual([
          "> beta",
          "[tool result] hold ok: released a, aborted false",
          "ack: beta",
        ])
        yield* session.end
        expect(yield* session.exit).toBe(0)
        expect(linesOf(session.err())).toStrictEqual([
          note.thread(thread),
          note.heldAtStart(holder.pid),
          note.behindProcess(thread, holder.pid),
          note.resume("assistant", thread, db, queue),
        ])
        expect(yield* lines(at("tool-log"))).toStrictEqual(["a"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a chat started on a thread whose process was killed reports the lost run, runs the next line, and runs no tool again (O2, F04)",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const lost = yield* spindleWith(gate, [
          "run",
          "assistant",
          "-m",
          call("hold", { name: "a" }),
          ...dir,
          "--db",
          db,
        ])
        const thread = yield* threadOf(lost)
        yield* until("the tool to start", exists(at("tool-entered-a")))
        yield* lost.signal("SIGKILL")
        yield* lost.exit
        const session = yield* chat(gate, ["assistant", "--thread", thread, ...dir, "--db", db])
        yield* prompt(session, 1)
        expect(linesOf(session.err())).toStrictEqual([note.thread(thread), note.status("failed", "execution_lost")])
        yield* session.type("next\n")
        yield* session.end
        expect(yield* session.exit).toBe(0)
        // The result that the repair stored is history, so it does not print.
        expect(linesOf(session.out())).toStrictEqual(["> next", "ack: next", "> "])
        expect(yield* toolRows(db, thread)).toStrictEqual([["error", CLOSING.lost]])
        expect(yield* lines(at("tool-log"))).toStrictEqual(["a"])
        expect(yield* runStatusIn(db, thread)).toStrictEqual(["idle", "stop_on_response"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a line typed while another writer locks the database is refused with a note, and the next line works (O12, F10)",
    () =>
      Effect.gen(function* () {
        const { gate, db } = yield* setup
        const session = yield* chat(gate, ["assistant", ...dir, "--db", db], { busyTimeoutMs: 200 })
        yield* session.type("one\n")
        yield* prompt(session, 2)
        const thread = yield* threadOf(session)
        const sql = yield* Effect.provide(SqlClient, yield* Layer.build(Layer.fresh(SqliteLive({ filename: db }))))
        yield* sql.unsafe("BEGIN IMMEDIATE")
        yield* session.type("locked\n")
        // The driver waits 5 seconds for the lock before it gives up, so this line takes that long to show.
        yield* printed("that refuses the line", session.err, /^spindle: the line was not sent: ./u)
        yield* sql.unsafe("COMMIT")
        yield* prompt(session, 3)
        expect(yield* queuedIn(db, thread)).toStrictEqual([])
        yield* session.type("after\n")
        yield* prompt(session, 4)
        yield* session.end
        expect(yield* session.exit).toBe(0)
        expect(linesOf(session.out())).toStrictEqual(["> one", "ack: one", "> locked", "> after", "ack: after", "> "])
        expect(yield* messagesOf(db, thread)).toStrictEqual([
          ["user", "one"],
          ["assistant", "ack: one"],
          ["user", "after"],
          ["assistant", "ack: after"],
        ])
        expect(linesOf(session.err()).at(-1)).toBe(note.resume("assistant", thread, db, queue))
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    90_000,
  )

  // A chat whose reader takes the first bytes of a long reply and then nothing until the test says so. The shell becomes
  // the chat, so a signal and the exit code are the chat's own.
  const stuck = Effect.gen(function* () {
    const { gate, db, at } = yield* setup
    const reply = `${"x".repeat(2 * 1024 * 1024)} end of the reply`
    const responses = [
      { text: reply, toolCalls: [{ name: "echo", arguments: { text: "a" } }] },
      { text: "second reply" },
    ]
    yield* FileSystem.FileSystem.use((fs) => fs.writeFileString(at("long.json"), JSON.stringify({ responses })))
    const reader =
      'dd bs=1000 count=100 2>/dev/null; : > "$SPINDLE_GATE_DIR/paused"; while [ ! -e "$SPINDLE_GATE_DIR/read-on" ]; do sleep 0.05; done; cat'
    const script = `mkfifo "$SPINDLE_GATE_DIR/out"; { ${reader}; } < "$SPINDLE_GATE_DIR/out" & exec "$@" > "$SPINDLE_GATE_DIR/out"`
    const session = yield* shell(gate, script, ["chat", "assistant", ...dir, "--db", db, "--script", at("long.json")])
    yield* session.type("go\n")
    // The signal reaches the reader too, and dd would drop what it is copying.
    yield* until("the reader to pause", exists(at("paused")))
    const press = (answer: string | RegExp) =>
      Effect.andThen(session.signal("SIGINT"), printed("that answers Ctrl-C", session.err, answer))
    return { session, db, reply, press, readOn: touch(at("read-on")), thread: yield* threadOf(session) }
  })

  for (const presses of [1, 2]) {
    it.live(
      `${presses === 1 ? "the first Ctrl-C stops" : "the second Ctrl-C aborts"} a run while the reader of standard output is stuck, and the transcript stays in order`,
      () =>
        Effect.gen(function* () {
          const { session, db, reply, press, readOn, thread } = yield* stuck
          yield* press(note.stopping)
          if (presses === 2) {
            yield* press(note.aborting)
          }
          expect(session.out()).not.toContain("end of the reply")
          yield* readOn
          yield* prompt(session, 2)
          const shown = session.out()
          // Compared by position, so a failure does not print the whole reply.
          expect(shown.indexOf(reply)).toBeGreaterThan(-1)
          expect(shown.indexOf("> ", 2)).toBeGreaterThan(shown.indexOf(reply))
          expect(shown.slice(-1000)).not.toContain("second reply")
          expect((yield* runStatusIn(db, thread))[0]).toBe("idle")
          yield* session.end
          expect(yield* session.exit).toBe(0)
          expect(linesOf(session.err()).at(-1)).toBe(note.resume("assistant", thread, db, queue))
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      45_000,
    )
  }

  it.live(
    "the third Ctrl-C ends the chat while the reader of standard output is still stuck",
    () =>
      Effect.gen(function* () {
        const { session, db, press, readOn, thread } = yield* stuck
        yield* press(note.stopping)
        yield* press(note.aborting)
        yield* session.signal("SIGINT")
        yield* printed("that resumes", session.err, note.resume("assistant", thread, db, queue))
        yield* until(
          "the chat to exit",
          Effect.map(processAlive(session.pid), (alive) => !alive),
        )
        yield* readOn
        expect(yield* session.exit).toBe(0)
        expect((yield* runStatusIn(db, thread))[0]).toBe("idle")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )

  it.live(
    "SIGTERM ends the chat while the reader of standard output is still stuck",
    () =>
      Effect.gen(function* () {
        const { session, readOn } = yield* stuck
        yield* session.signal("SIGTERM")
        yield* until(
          "the chat to exit",
          Effect.map(processAlive(session.pid), (alive) => !alive),
        )
        yield* readOn
        expect(yield* session.exit).not.toBe(0)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )

  for (const [title, redirect, line] of [
    ["its first prompt cannot be written", "", undefined],
    ["standard error shares the stuck pipe", "2>&1", "go\n"],
  ] as const) {
    it.live(
      `repeated Ctrl-C ends the chat when ${title}`,
      () =>
        Effect.gen(function* () {
          const { gate, db, at } = yield* setup
          yield* FileSystem.FileSystem.use((fs) =>
            fs.writeFileString(at("long.json"), JSON.stringify({ responses: [{ text: "x".repeat(2 * 1024 * 1024) }] })),
          )
          // Without a line to send, something else fills the pipe before the chat starts, and nothing reads it.
          const fill = line === undefined ? "dd if=/dev/zero bs=65536 count=4 >&3 2>/dev/null & sleep 0.3;" : ""
          const script = `mkfifo "$SPINDLE_GATE_DIR/out"; exec 3<> "$SPINDLE_GATE_DIR/out"; ${fill} exec "$@" >&3 ${redirect}`
          const session = yield* shell(gate, script, [
            "chat",
            "assistant",
            ...dir,
            "--db",
            db,
            "--script",
            at("long.json"),
          ])
          if (line !== undefined) {
            yield* session.type(line)
          }
          yield* until(
            "the thread",
            Effect.map(
              Effect.orElseSucceed(
                query(
                  db,
                  line === undefined ? "SELECT id FROM threads" : "SELECT id FROM messages WHERE role='assistant'",
                ),
                () => [],
              ),
              (rows) => rows.length > 0,
            ),
          )
          yield* Effect.sleep("1 second")
          const gone = Effect.map(processAlive(session.pid), (alive) => !alive)
          for (let press = 0; press < 4 && !(yield* gone); press += 1) {
            yield* session.signal("SIGINT")
            yield* Effect.sleep("700 millis")
          }
          yield* until("the chat to exit", gone)
        }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
      45_000,
    )
  }

  it.live(
    "Ctrl-C at the prompt ends the chat while the reader of standard error is stuck",
    () =>
      Effect.gen(function* () {
        const { gate, db } = yield* setup
        // Something else fills the pipe before the chat starts, and nothing reads it.
        const script =
          'mkfifo "$SPINDLE_GATE_DIR/err"; exec 3<> "$SPINDLE_GATE_DIR/err"; dd if=/dev/zero bs=65536 count=4 >&3 2>/dev/null & sleep 0.3; exec "$@" 2>&3 3>&-'
        const session = yield* shell(gate, script, ["chat", "assistant", ...dir, "--db", db])
        yield* prompt(session, 1)
        yield* session.signal("SIGINT")
        yield* until(
          "the chat to exit",
          Effect.map(processAlive(session.pid), (alive) => !alive),
        )
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )

  it.live(
    "when the reader of standard error goes away, Ctrl-C still stops the run and the chat exits 0",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        // The reader takes the thread line and closes its end. It shows the line apart from the prompt.
        const script =
          'mkfifo "$SPINDLE_GATE_DIR/err"; { head -n 1 >&2; : > "$SPINDLE_GATE_DIR/closed"; } < "$SPINDLE_GATE_DIR/err" & exec "$@" 2> "$SPINDLE_GATE_DIR/err"'
        const session = yield* shell(gate, script, ["chat", "assistant", ...dir, "--db", db])
        const thread = yield* threadOf(session)
        yield* until("the reader to close its end", exists(at("closed")))
        yield* session.type(`${call("hold", { name: "a", watch: true })}\n`)
        yield* until("the tool to start", exists(at("tool-entered-a")))
        yield* session.signal("SIGINT")
        yield* Effect.sleep("300 millis")
        yield* touch(at("release-a"))
        yield* until(
          "the run to stop",
          Effect.map(runStatusIn(db, thread), ([state]) => state === "idle"),
        )
        yield* session.end
        expect(yield* session.exit).toBe(0)
        expect(yield* toolRows(db, thread)).toStrictEqual([["success", "released a, aborted false"]])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    45_000,
  )

  it.live(
    "when the reader of standard output goes away, the chat settles the run, prints the resume line, and exits 1 (O16, F25)",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        // The reader takes one line and closes its end of the pipe once the test says so, which is after the tool
        // started. The next line the command prints is the tool's result, so that write is the one that fails. The
        // command's own exit code goes to a file, because the exit code of a pipeline is the reader's.
        const reader =
          'read line; echo "$line"; while [ ! -e "$SPINDLE_GATE_DIR/close-reader" ]; do sleep 0.05; done; exec 0<&-; : > "$SPINDLE_GATE_DIR/reader-closed"'
        const script = `( "$@"; echo $? > "$SPINDLE_GATE_DIR/chat-exit" ) | { ${reader}; }`
        const session = yield* shell(gate, script, ["chat", "assistant", ...dir, "--db", db])
        yield* session.type(`${call("hold", { name: "a", watch: true })}\n`)
        yield* until("the tool to start", exists(at("tool-entered-a")))
        yield* touch(at("close-reader"))
        yield* until("the reader to close its end", exists(at("reader-closed")))
        const thread = yield* threadOf(session)
        yield* touch(at("release-a"))
        const exitFile = at("chat-exit")
        yield* until("the command to exit", exists(exitFile))
        yield* until(
          "the exit code",
          Effect.map(lines(exitFile), (codes) => codes.length > 0),
        )
        expect(yield* lines(exitFile)).toStrictEqual(["1"])
        yield* session.end
        yield* session.exit
        const notes = linesOf(session.err())
        expect(notes.slice(-2)).toStrictEqual([note.outputClosed, note.resume("assistant", thread, db, queue)])
        expect(notes.filter((line) => /^\s+at /u.test(line))).toStrictEqual([])
        expect((yield* runStatusIn(db, thread))[0]).toBe("idle")
        expect(yield* toolRows(db, thread)).toStrictEqual([["success", "released a, aborted false"]])
        expect(yield* exists(at("tool-aborted-a"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )
})
