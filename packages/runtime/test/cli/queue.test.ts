/* oxlint-disable vitest/max-expects -- Each test here asserts several facets of one run that a spec rule groups together. */
import { describe, expect, it } from "@effect/vitest"
import type { Message } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import { PlatformLive } from "#platform"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { peekQueued } from "#runtime/scripts/store-fixtures.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import {
  entries,
  exists,
  lines,
  probe,
  queueFixtureArgs as project,
  query,
  setupWithPrefix,
  spawn,
  spindle,
  threadIn,
  touch,
  until,
  whileFrozen,
} from "#runtime/test/cli/processes.ts"
import type { Child } from "#runtime/test/cli/processes.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const shape = (messages: readonly Message[]) =>
  messages.map((message) => [message.role, message.role === "tool" ? message.tool_status : message.content])

const setup = setupWithPrefix("spindle-queue-")

const pendingSeqs = (db: string, thread: string) =>
  Effect.map(
    query(db, "SELECT seq FROM queue WHERE thread_id = ? AND disposition = 'pending' ORDER BY seq", [thread]),
    (rows) => rows.map((row) => row.seq),
  )

describe("spindle across processes", () => {
  it.live(
    "two processes that send to one thread at once run one execution and store each message once",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const first = yield* spindle(gate, ["run", "assistant", "-m", "setup", ...project, "--db", db])
        expect(yield* first.exit).toBe(0)
        const thread = yield* threadIn(first)
        yield* touch(at("hold-model"))
        const a = yield* spindle(gate, ["send", thread, "-m", "alpha", ...project, "--db", db])
        const b = yield* spindle(gate, ["send", thread, "-m", "beta", ...project, "--db", db])
        const queued = (child: Child) => child.err.some((line) => line.endsWith("so the message waits in its queue"))
        yield* until(
          "one process to queue behind the other",
          Effect.sync(() => queued(a) || queued(b)),
        )
        yield* until(
          "the other process to enter the model",
          Effect.map(entries(gate), (names) => names.some((name) => name.startsWith("model-entered-"))),
        )
        const [owner, waiter] = queued(a) ? [b, a] : [a, b]
        const status = yield* spindle(gate, ["status", thread, "--db", db])
        expect(yield* status.exit).toBe(0)
        expect(status.out[0]).toMatch(/^running none since /u)
        expect(status.out[1]).toBe(`held by process ${owner.pid}`)
        yield* touch(at("release-model"))
        expect([yield* owner.exit, yield* waiter.exit]).toStrictEqual([0, 0])
        const requests = (yield* entries(gate)).filter((name) => name.startsWith("request-"))
        expect(
          requests.every(
            (name) => name.startsWith(`request-${owner.pid}-`) || name.startsWith(`request-${first.pid}-`),
          ),
        ).toBe(true)
        const messages = yield* Effect.flatMap(MessageStore, (store) =>
          Effect.map(store.getMessages(thread, { order: "asc", includeSilent: true }), (result) => result.messages),
        ).pipe(Effect.provide(storeAt(db)))
        const human = messages.filter((message) => message.role === "user").map((message) => message.content)
        expect(human.slice(0, 1)).toStrictEqual(["setup"])
        expect([...human.slice(1)].toSorted()).toStrictEqual(["alpha", "beta"])
        expect(waiter.out).toStrictEqual([])
        expect(owner.out).toStrictEqual(
          messages
            .slice(2)
            .filter((m) => m.role === "assistant")
            .map((m) => m.content),
        )
        expect(waiter.err.at(-1)).toBe(`spindle: idle (stop_on_response), thread ${thread}`)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a process killed in a model call leaves a thread that live observers settle as lost while another thread runs on",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        yield* touch(at("hold-model"))
        const lost = yield* spindle(gate, ["run", "assistant", "-m", "first", ...project, "--db", db])
        const thread = yield* threadIn(lost)
        const other = yield* spindle(gate, ["run", "assistant", "-m", "elsewhere", ...project, "--db", db])
        const otherThread = yield* threadIn(other)
        yield* until(
          "both processes to enter the model",
          Effect.map(entries(gate), (names) => names.filter((name) => name.startsWith("model-entered-")).length === 2),
        )
        // An observer that opened the file before the crash, and two senders whose messages wait in the queue.
        const observer = yield* Layer.build(storeAt(db))
        const runStore = yield* Effect.provide(RunStore, observer)
        const threadStore = yield* Effect.provide(ThreadStore, observer)
        const messageStore = yield* Effect.provide(MessageStore, observer)
        const x = yield* spindle(gate, ["send", thread, "-m", "x", ...project, "--db", db])
        yield* until(
          "x to queue",
          Effect.sync(() => x.err.some((line) => line.includes("waits in its queue"))),
        )
        const y = yield* spindle(gate, ["send", thread, "-m", "y", ...project, "--db", db])
        yield* until(
          "y to queue",
          Effect.sync(() => y.err.some((line) => line.includes("waits in its queue"))),
        )
        const queued = yield* pendingSeqs(db, thread)
        // Fix round 1, item 13: the senders are stopped while the observer settles the loss, so the lost status and the
        // entries it left are read before a successor can claim the thread.
        const recovered = yield* whileFrozen(
          x,
          whileFrozen(
            y,
            Effect.gen(function* () {
              yield* lost.signal("SIGKILL")
              yield* lost.exit
              yield* runStore.recoverLost(thread)
              return {
                status: (yield* threadStore.getThread(thread)).status,
                holder: yield* runStore.holderOf(thread),
                pending: yield* pendingSeqs(db, thread),
              }
            }),
          ),
        )
        expect(queued).toHaveLength(2)
        expect(recovered).toMatchObject({
          status: { state: "failed", reason: "execution_lost" },
          holder: null,
          pending: queued,
        })
        // Server rule 22: x and y wake their thread, so a live sender's poll takes them over. The successor's model
        // call waits at the same gate, and the other thread runs on.
        expect((yield* threadStore.getThread(otherThread)).status).toMatchObject({ state: "running", reason: null })
        yield* touch(at("release-model"))
        expect(yield* other.exit).toBe(0)
        // A sender reports its run lost, or the successor's delivery when its own process took the entry over first.
        for (const sender of [x, y]) {
          const code = yield* sender.exit
          expect(sender.err.at(-1)).toMatch(
            code === 1
              ? `spindle: the run of thread ${thread} ended execution_lost. Your message is still queued and the next run of this thread will deliver it.`
              : /^spindle: idle \(stop_on_response\)/u,
          )
        }
        expect(
          shape((yield* messageStore.getMessages(thread, { order: "asc", includeSilent: true })).messages),
        ).toStrictEqual([
          ["user", "first"],
          ["user", "x"],
          ["user", "y"],
          ["assistant", "ack: first | x | y"],
        ])
        expect(yield* runStore.queueLength(thread)).toBe(0)
        expect((yield* threadStore.getThread(thread)).status).toMatchObject({
          state: "idle",
          reason: "stop_on_response",
        })
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a process killed in a tool leaves the response and the first result, an error result for the open call, and the queue",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const calls = JSON.stringify([
          { name: "echo", arguments: { text: "one" } },
          { name: "hold", arguments: { name: "b" } },
        ])
        const run = yield* spindle(gate, ["run", "assistant", "-m", `call:${calls}`, ...project, "--db", db])
        const thread = yield* threadIn(run)
        yield* until("the second tool to start", exists(at("tool-entered-b")))
        const token = yield* spindle(gate, ["send", thread, "-m", "token", ...project, "--db", db])
        yield* until(
          "the token to queue",
          Effect.sync(() => token.err.some((line) => line.includes("waits in its queue"))),
        )
        const services = yield* Layer.build(storeAt(db))
        const messageStore = yield* Effect.provide(MessageStore, services)
        const threadStore = yield* Effect.provide(ThreadStore, services)
        const runStore = yield* Effect.provide(RunStore, services)
        const queued = yield* pendingSeqs(db, thread)
        // Fix round 1, item 13: the sender is stopped while the observer settles the loss, so the lost status, the
        // repaired call and the entry the crash left are read before a successor can claim the thread.
        const recovered = yield* whileFrozen(
          token,
          Effect.gen(function* () {
            yield* run.signal("SIGKILL")
            yield* run.exit
            yield* runStore.recoverLost(thread)
            const stored = (yield* messageStore.getMessages(thread, { order: "asc", includeSilent: true })).messages
            return {
              status: (yield* threadStore.getThread(thread)).status,
              pending: yield* pendingSeqs(db, thread),
              last: stored.at(-1),
            }
          }),
        )
        expect(queued).toHaveLength(1)
        expect(recovered).toMatchObject({
          status: { state: "failed", reason: "execution_lost" },
          pending: queued,
          last: { role: "tool", name: "hold", content: CLOSING.lost },
        })
        // Server rule 22: the token wakes its thread, so the waiting sender's own poll delivers it after the loss,
        // whether the sender first reported the loss or not.
        expect([0, 1]).toContain(yield* token.exit)
        const stored = (yield* messageStore.getMessages(thread, { order: "asc", includeSilent: true })).messages
        expect(shape(stored)).toStrictEqual([
          ["user", `call:${calls}`],
          ["assistant", null],
          ["tool", "success"],
          ["tool", "error"],
          ["user", "token"],
          ["assistant", "ack: token"],
        ])
        expect(stored[3]).toMatchObject({ name: "hold", content: CLOSING.lost, prompt: "assistant" })
        expect((yield* threadStore.getThread(thread)).status).toMatchObject({
          state: "idle",
          reason: "stop_on_response",
        })
        expect(yield* runStore.queueLength(thread)).toBe(0)
        const after = yield* spindle(gate, ["send", thread, "-m", "after", ...project, "--db", db])
        expect(yield* after.exit).toBe(0)
        expect(after.out).toStrictEqual(["ack: after"])
        expect(yield* lines(at("tool-log"))).toStrictEqual(["echo one", "b"])
        expect(
          shape((yield* messageStore.getMessages(thread, { order: "asc", includeSilent: true })).messages).slice(6),
        ).toStrictEqual([
          ["user", "after"],
          ["assistant", "ack: after"],
        ])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a terminate from another process aborts the running tool, and every later admission fails",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const hold = JSON.stringify([{ name: "hold", arguments: { name: "t", watch: true } }])
        const run = yield* spindle(gate, ["run", "assistant", "-m", `call:${hold}`, ...project, "--db", db])
        const thread = yield* threadIn(run)
        yield* until("the tool to start", exists(at("tool-entered-t")))
        const queued = yield* spawn(gate, probe, [
          "queue-message",
          "--thread",
          thread,
          "--role",
          "user",
          "--content",
          "q",
          ...project,
          "--db",
          db,
        ])
        expect(yield* queued.exit).toBe(0)
        const terminate = yield* spawn(gate, probe, ["terminate", "--thread", thread, ...project, "--db", db])
        expect(yield* terminate.exit).toBe(0)
        expect(yield* run.exit).toBe(0)
        expect(run.err.at(-1)).toBe(`spindle: idle (aborted) after 1 step, thread ${thread}`)
        expect(yield* exists(at("tool-aborted-t"))).toBe(true)
        const status = yield* spindle(gate, ["status", thread, "--db", db])
        expect(yield* status.exit).toBe(0)
        expect(status.out).toStrictEqual([
          expect.stringMatching(/^idle aborted since /u),
          "queued 1",
          expect.stringMatching(/^terminated \d{4}-\d\d-\d\dT.*Z \(\d{16}\)$/u),
        ])
        const refusal = `thread ${thread} is terminated, so it takes no new message, queued work, or execution`
        const send = yield* spindle(gate, ["send", thread, "-m", "late", ...project, "--db", db])
        expect(yield* send.exit).toBe(1)
        expect(send.err.at(-1)).toBe(`spindle: ${refusal}`)
        for (const args of [
          ["queue-message", "--role", "user", "--content", "late"],
          ["queue-tool", "--tool", "echo", "--args", '{"text":"late"}'],
        ]) {
          const refused = yield* spawn(gate, probe, [...args, "--thread", thread, ...project, "--db", db])
          expect(yield* refused.exit).toBe(1)
          expect(refused.out).toStrictEqual([`refused ${refusal}`])
        }
        expect((yield* entries(gate)).filter((name) => name.startsWith("request-"))).toHaveLength(1)
        expect(yield* lines(at("tool-log"))).toStrictEqual(["t"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "a remotely terminated run exits after reporting its outcome even when its tool ignores the abort",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const hold = JSON.stringify([{ name: "hold", arguments: { name: "stubborn" } }])
        const run = yield* spindle(gate, ["run", "assistant", "-m", `call:${hold}`, ...project, "--db", db])
        const thread = yield* threadIn(run)
        yield* until("the tool to start", exists(at("tool-entered-stubborn")))
        const terminate = yield* spawn(gate, probe, ["terminate", "--thread", thread, ...project, "--db", db])
        expect(yield* terminate.exit).toBe(0)
        const outcome = `spindle: idle (aborted) after 1 step, thread ${thread}`
        yield* until(
          "the aborted outcome",
          Effect.sync(() => run.err.includes(outcome)),
        )
        expect(yield* run.exit.pipe(Effect.timeout("5 seconds"))).toBe(0)
        expect(run.err.at(-1)).toBe(outcome)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "one Ctrl-C ends a waiting sender and leaves its message with the running process",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const hold = JSON.stringify([{ name: "hold", arguments: { name: "owner" } }])
        const owner = yield* spindle(gate, ["run", "assistant", "-m", `call:${hold}`, ...project, "--db", db])
        const thread = yield* threadIn(owner)
        yield* until("the owner to enter the tool", exists(at("tool-entered-owner")))
        const waiter = yield* spindle(gate, ["send", thread, "-m", "waiting", ...project, "--db", db])
        yield* until(
          "the sender to queue its message",
          Effect.sync(() => waiter.err.some((line) => line.includes("waits in its queue"))),
        )
        const services = yield* Layer.build(storeAt(db))
        const store = yield* Effect.provide(RunStore, services)
        const peek = Effect.provide(peekQueued(thread), services)
        const claim = yield* store.holderOf(thread)
        const entry = yield* peek
        expect(claim?.pid).toBe(owner.pid)
        expect(entry).toMatchObject({ kind: "message", message: { content: "waiting" } })
        yield* waiter.signal("SIGINT")
        expect(yield* waiter.exit.pipe(Effect.timeout("5 seconds"))).toBe(130)
        expect(waiter.err.at(-1)).toBe(
          "spindle: Your message is still queued and the next run of this thread will deliver it.",
        )
        expect(yield* store.holderOf(thread)).toStrictEqual(claim)
        expect(yield* peek).toStrictEqual(entry)
        yield* touch(at("release-owner"))
        expect(yield* owner.exit).toBe(0)
        expect(owner.out.at(-1)).toBe("ack: waiting")
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "the first Ctrl-C of spindle run lets the running tool finish and stops before the next step",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const hold = JSON.stringify([{ name: "hold", arguments: { name: "a" } }])
        const run = yield* spindle(gate, ["run", "assistant", "-m", `call:${hold}`, ...project, "--db", db])
        const thread = yield* threadIn(run)
        yield* until("the tool to start", exists(at("tool-entered-a")))
        yield* run.signal("SIGINT")
        yield* until(
          "the stop note",
          Effect.sync(() => run.err.some((line) => line.includes("Press Ctrl-C again"))),
        )
        yield* touch(at("release-a"))
        expect(yield* run.exit).toBe(0)
        expect(run.err.at(-1)).toBe(`spindle: idle (aborted_by_user) after 1 step, thread ${thread}`)
        expect(run.out).toStrictEqual([
          `[tool call] hold {"name":"a"}`,
          "[tool result] hold success: released a, aborted false",
        ])
        expect((yield* entries(gate)).filter((name) => name.startsWith("request-"))).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "the second Ctrl-C of spindle run aborts a tool that ignores the signal and leaves the thread open",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const hold = JSON.stringify([{ name: "hold", arguments: { name: "b" } }])
        const run = yield* spindle(gate, ["run", "assistant", "-m", `call:${hold}`, ...project, "--db", db])
        const thread = yield* threadIn(run)
        yield* until("the tool to start", exists(at("tool-entered-b")))
        yield* run.signal("SIGINT")
        yield* until(
          "the stop note",
          Effect.sync(() => run.err.some((line) => line.includes("Press Ctrl-C again"))),
        )
        yield* run.signal("SIGINT")
        expect(yield* run.exit).toBe(0)
        expect(run.err.slice(-2)).toStrictEqual([
          `spindle: aborting thread ${thread}`,
          `spindle: idle (aborted_by_user) after 1 step, thread ${thread}`,
        ])
        const services = yield* Layer.build(storeAt(db))
        const messageStore = yield* Effect.provide(MessageStore, services)
        const threadStore = yield* Effect.provide(ThreadStore, services)
        const stored = (yield* messageStore.getMessages(thread, { order: "asc", includeSilent: true })).messages
        expect(stored.at(-1)).toMatchObject({ role: "tool", tool_status: "error", content: CLOSING.aborted })
        expect((yield* threadStore.getThread(thread)).terminated).toBeNull()
        const next = yield* spindle(gate, ["send", thread, "-m", "next", ...project, "--db", db])
        expect(yield* next.exit).toBe(0)
        expect(next.out).toStrictEqual(["ack: next"])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )

  it.live(
    "two processes run two threads at the same time",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        yield* touch(at("hold-model"))
        const one = yield* spindle(gate, ["run", "assistant", "-m", "one", ...project, "--db", db])
        const two = yield* spindle(gate, ["run", "assistant", "-m", "two", ...project, "--db", db])
        yield* until(
          "both processes to be inside a model call at once",
          Effect.map(entries(gate), (names) => names.filter((name) => name.startsWith("model-entered-")).length === 2),
        )
        expect((yield* entries(gate)).filter((name) => name.startsWith("model-left-"))).toStrictEqual([])
        yield* touch(at("release-model"))
        expect([yield* one.exit, yield* two.exit]).toStrictEqual([0, 0])
        expect([one.out, two.out]).toStrictEqual([["ack: one"], ["ack: two"]])
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    60_000,
  )
})
