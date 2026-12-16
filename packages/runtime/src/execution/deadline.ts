import { Clock, Duration, Effect, Option } from "effect"

// Every deadline is an absolute count of nanoseconds on the monotonic clock: one origin and one unit, which every bound
// that shares a deadline reads. A platform timer counts from its event loop's own clock, which has millisecond
// resolution and is read when the loop turns, so it can fire before the monotonic clock reaches the time it was set for.
// So a wait for a deadline sleeps again until the monotonic clock has passed it, and a result counts as in time only
// while that clock is before it. M4-3b fix rounds 2 and 3, F8.

const pastDeadline = (deadline: bigint) => Effect.map(Clock.monotonicTimeNanos, (now) => now >= deadline)

export const sleepUntil = (deadline: bigint): Effect.Effect<void> =>
  Effect.flatMap(Clock.monotonicTimeNanos, (now) =>
    now >= deadline
      ? Effect.void
      : Effect.andThen(Effect.sleep(Duration.nanos(deadline - now)), () => sleepUntil(deadline)),
  )

// The effect's value, when it finished while the clock was before the deadline. A value that arrived at or after the
// deadline goes to late, and the caller gets None, as it does when the deadline came first and interrupted the effect.
export const beforeDeadline = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  deadline: bigint,
  late: (value: A) => Effect.Effect<void> = () => Effect.void,
): Effect.Effect<Option.Option<A>, E, R> =>
  Effect.gen(function* () {
    const result = yield* Effect.raceFirst(Effect.asSome(effect), Effect.as(sleepUntil(deadline), Option.none<A>()))
    if (Option.isNone(result) || !(yield* pastDeadline(deadline))) {
      return result
    }
    yield* late(result.value)
    return Option.none<A>()
  })

// Start one budget before host preparation, queueing and worker startup.
export const withinMillis = <A, E, R>(timeoutMs: number, work: (deadline: bigint) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(timeoutMs) * 1_000_000n
    return yield* beforeDeadline(work(deadline), deadline)
  })
