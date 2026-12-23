import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { makeEventQueue } from "#runtime/server/event-queue.ts"

const queue = () => {
  const sent: string[] = []
  const events = makeEventQueue<string, never>(
    () => undefined,
    (_threadId, { eventType }, to) => Effect.sync(() => sent.push(`${eventType} to ${[...to].join(" and ")}`)),
  )
  const emit = (eventType: string, ...subscribers: string[]) =>
    events.enqueue(
      "thread",
      { eventType, data: null, timestamp: 0, screen: Effect.succeed(new Set()) },
      new Set(subscribers),
    )
  return { ...events, sent, emit }
}

for (const [outcome, before] of [
  ["commits", []],
  ["rolls back", ["during to a"]],
] as const) {
  it.effect(`an event emitted while a transaction ${outcome} waits only for frames that arrive`, () =>
    Effect.gen(function* () {
      const events = queue()
      const settle = events.closing(3)
      events.emit("during", "a")
      yield* events.deliverBefore(3)
      expect(events.sent).toStrictEqual([])
      settle(outcome === "commits")
      // Frame 3 is drained after the outcome. When its transaction rolled back, this frame belongs to a later one.
      yield* events.deliverBefore(3)
      expect(events.sent).toStrictEqual(before)
      yield* events.deliverBefore(4)
      expect(events.sent).toStrictEqual(["during to a"])
    }),
  )
}

it.effect("an event reaches a subscriber once it joins, and forgets one that fails", () =>
  Effect.gen(function* () {
    const events = queue()
    const joins = events.register("thread")
    const fails = events.register("thread")
    events.emit("first", "open")
    fails.failed()
    events.emit("second")
    yield* events.deliverBefore(1)
    expect(events.sent).toStrictEqual(["first to open"])
    joins.joined("late")
    joins.failed()
    yield* events.deliverBefore(1)
    yield* events.deliverBefore(1)
    expect(events.sent).toStrictEqual(["first to open", "first to late", "second to late"])
  }),
)
