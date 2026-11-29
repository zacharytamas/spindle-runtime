import { Clock, Duration, Effect, Fiber, Option, type Scope } from "effect"

export class Callback {
  deadlineNanos: bigint | undefined

  constructor(parentDeadline?: bigint) {
    this.deadlineNanos = parentDeadline
  }

  #finished = false
  #expired = false
  #overdue: (() => boolean) | undefined
  #release: (() => void) | undefined

  get finished() {
    return this.#finished
  }

  get pastDeadline() {
    return this.#expired || this.#overdue?.() === true
  }

  within<A, E, R, T>(
    effect: Effect.Effect<A, E, R>,
    timeout: Duration.Duration,
    onTimeout: () => T,
    toolScope?: Scope.Scope,
  ) {
    const bounded = Effect.gen({ self: this }, function* () {
      const clock = yield* Clock.Clock
      const start = yield* clock.monotonicTimeNanos
      const own = Duration.isFinite(timeout) ? start + Duration.toNanosUnsafe(timeout) : undefined
      if (own !== undefined && (this.deadlineNanos === undefined || own < this.deadlineNanos)) this.deadlineNanos = own
      const deadline = this.deadlineNanos
      if (deadline === undefined) return yield* effect
      if (deadline <= start) {
        this.expire()
        return yield* Effect.fail(onTimeout())
      }
      const overdue = () => clock.monotonicTimeNanosUnsafe() >= deadline
      this.#overdue = overdue
      const work = Effect.asSome(Effect.result(effect))
      const timer = Effect.as(clock.sleep(Duration.nanos(deadline - start)), Option.none())
      const result = yield* toolScope ? Effect.raceFirst(timer, work) : Effect.raceFirst(work, timer)
      if (Option.isNone(result) || overdue()) {
        this.expire()
        return yield* Effect.fail(onTimeout())
      }
      return yield* Effect.fromResult(result.value)
    })
    // The tool's execution scope outlives interruption of its step, so an abort can still wait for this deadline.
    return toolScope
      ? bounded.pipe(Effect.forkIn(toolScope, { startImmediately: true }), Effect.flatMap(Fiber.join))
      : bounded.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (this.pastDeadline) this.expire()
            }),
          ),
        )
  }

  expire() {
    this.#expired = true
    this.#release?.()
    this.#release = undefined
  }

  invoke<A>(invoke: () => PromiseLike<A> | A, register?: () => () => void) {
    try {
      const value = invoke()
      if (!value || typeof (value as PromiseLike<A>).then !== "function") {
        this.#finished = true
        return Promise.resolve(value)
      }
      const result = Promise.resolve(value).finally(() => {
        this.#finished = true
        this.#release?.()
        this.#release = undefined
      })
      this.#release = register?.()
      return result
    } catch (error) {
      this.#finished = true
      throw error
    }
  }
}
