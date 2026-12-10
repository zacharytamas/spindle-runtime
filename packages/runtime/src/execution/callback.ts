import { Clock, Duration, Effect, Fiber, Function, Option } from "effect"
import type { Scope } from "effect"
import { sleepUntil } from "#runtime/execution/deadline.ts"
import type { LinkRun } from "#runtime/store/model.ts"

export class Callback {
  deadlineNanos: bigint | undefined
  // Server rule 6 and M4-3b fix round 1, F8: an endpoint request's token carries the request's signal, which aborts when
  // the request's scope closes.
  readonly signal: AbortSignal | undefined

  constructor(parentDeadline?: bigint, signal?: AbortSignal, clock?: Clock.Clock) {
    this.deadlineNanos = parentDeadline
    this.signal = signal
    // Server rule 6 and M4-3b fix round 3: a token whose owner gives it the clock is past its deadline as soon as the
    // monotonic clock is, before any timer reports it, so a write its handle admits after the deadline does not commit.
    if (clock) {
      this.#overdue = () => this.deadlineNanos !== undefined && clock.monotonicTimeNanosUnsafe() >= this.deadlineNanos
    }
  }

  #finished = false
  #expired = false
  #overdue: (() => boolean) | undefined
  #release: (() => void) | undefined
  readonly #ends = new Set<() => void>()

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
      if (own !== undefined && (this.deadlineNanos === undefined || own < this.deadlineNanos)) {
        this.deadlineNanos = own
      }
      const deadline = this.deadlineNanos
      if (deadline === undefined) {
        return yield* effect
      }
      if (deadline <= start) {
        this.expire()
        return yield* Effect.fail(onTimeout())
      }
      const overdue = () => clock.monotonicTimeNanosUnsafe() >= deadline
      this.#overdue = overdue
      const work = Effect.asSome(Effect.result(effect))
      const timer = Effect.as(sleepUntil(deadline), Option.none())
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
              if (this.pastDeadline) {
                this.expire()
              }
            }),
          ),
        )
  }

  expire() {
    this.#expired = true
    this.#release?.()
    this.#release = undefined
    this.#end()
  }

  // Code execution design note rule 19: runs listener once when the callback returns, throws, times out, or its signal
  // aborts, so work its handle started without awaiting stops with it. The result unregisters the listener. A callback
  // that already ended calls listener at once, and the end and the abort together call it once.
  onEnd(listener: () => void) {
    const { signal } = this
    if (this.#finished || this.pastDeadline || signal?.aborted) {
      listener()
      return Function.constVoid
    }
    let active = true
    const unsubscribe = () => {
      active = false
      this.#ends.delete(end)
      signal?.removeEventListener("abort", end)
    }
    const end = () => {
      if (!active) {
        return
      }
      unsubscribe()
      listener()
    }
    this.#ends.add(end)
    signal?.addEventListener("abort", end, { once: true })
    return unsubscribe
  }

  #finish() {
    this.#finished = true
    this.#end()
  }

  #end() {
    const ends = [...this.#ends]
    this.#ends.clear()
    for (const end of ends) {
      end()
    }
  }

  invoke<A>(invoke: () => PromiseLike<A> | A, register?: () => () => void) {
    try {
      const value = invoke()
      if (!value || typeof (value as PromiseLike<A>).then !== "function") {
        this.#finish()
        return Promise.resolve(value)
      }
      const result = Promise.resolve(value).finally(() => {
        this.#finish()
        this.#release?.()
        this.#release = undefined
      })
      this.#release = register?.()
      return result
    } catch (error) {
      this.#finish()
      throw error
    }
  }
}

// Rules C24 and C29: a direct run that an endpoint request's handle starts is pending on the request and ends when its
// signal aborts, as one pending on a flow ends with that flow.
export const linkRun = (callback: Callback | undefined): { readonly run?: LinkRun } =>
  callback?.signal ? { run: { signal: callback.signal, track: () => Function.constVoid } } : {}
