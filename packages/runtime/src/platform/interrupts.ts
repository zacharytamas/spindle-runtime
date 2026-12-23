import { EventEmitter } from "node:events"
import { Context, Effect, Queue, Runtime } from "effect"
import type { Scope } from "effect"

const listen = (
  signals: EventEmitter,
  signal: "SIGINT" | "SIGTERM" = "SIGINT",
): Effect.Effect<Queue.Dequeue<void>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const queue = yield* Queue.make<undefined>()
    const offer = () => Queue.offerUnsafe(queue, undefined)
    yield* Effect.acquireRelease(
      Effect.sync(() => signals.on(signal, offer)),
      () => Effect.sync(() => signals.off(signal, offer)),
    )
    return queue
  })

export const Interrupts = Context.Reference("spindle/Interrupts", { defaultValue: () => ({ listen: listen(process) }) })

// Server design note rule 25: SIGTERM reaches a command that shuts down in order, which then exits 0. A signal that no
// command listens for interrupts the command.
export const Terminations = Context.Reference("spindle/Terminations", {
  defaultValue: () => ({ listen: listen(process, "SIGTERM") }),
})

// Set when a command, or the signal that ends it, gives up on a reader that takes no more of its output.
export const output = { abandoned: false }

export const runMain = <A, E>(effect: Effect.Effect<A, E>) => {
  // oxlint-disable-next-line unicorn/prefer-event-target -- shares listen() with process and uses emit()'s listener-present boolean
  const keyboard = new EventEmitter()
  Runtime.makeRunMain(({ fiber, teardown }) => {
    let signalled = false
    const onSignal = (signal: string) => {
      signalled = true
      if (signal === "SIGHUP" || !keyboard.emit(signal)) {
        // The reader can be stuck, and a signal must end the command all the same.
        output.abandoned = true
        fiber.interruptUnsafe(fiber.id)
      }
    }
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
    for (const signal of signals) {
      process.on(signal, onSignal)
    }
    fiber.addObserver((result) => {
      for (const signal of signals) {
        process.off(signal, onSignal)
      }
      teardown(result, (code) => {
        const exit = () => process.exit(code)
        // An abandoned tool may keep a timer alive. Flush the exit lines before ending the process.
        if (output.abandoned) {
          // The output can be stuck, so its last lines get a moment and no more.
          setTimeout(exit, 500)
        }
        process.stdout.write("", () => {
          // After a signal, notes that nobody reads do not hold the exit either.
          if (signalled) {
            setTimeout(exit, 500)
          }
          process.stderr.write("", exit)
        })
      })
    })
  })(
    effect.pipe(
      Effect.provideService(Interrupts, { listen: listen(keyboard) }),
      Effect.provideService(Terminations, { listen: listen(keyboard, "SIGTERM") }),
    ),
  )
}
