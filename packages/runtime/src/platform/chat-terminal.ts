import { format } from "node:util"
import { Effect, Latch, Queue } from "effect"
import type { Cause, Console } from "effect"
import { output as commandOutput } from "#runtime/platform/interrupts.ts"

// Bun's console.error stops the whole process while the pipe it writes to is full, so no signal arrives. A stream write
// returns at once on both runtimes. Like console.error, a note whose reader has gone is dropped.
const dropped = () => undefined
export const chatConsole: Console.Console = Object.assign(Object.create(globalThis.console), {
  error: (...args: readonly unknown[]) => {
    if (!process.stderr.listeners("error").includes(dropped)) {
      process.stderr.on("error", dropped)
    }
    process.stderr.write(`${format(...args)}\n`)
  },
})

export const openChatTerminal = Effect.gen(function* () {
  const closed = yield* Latch.make()
  // Ends the write that waits for its reader.
  let release: () => void = () => undefined
  const lines = yield* Queue.make<string, Cause.Done>()
  const input = process.stdin
  const output = process.stdout
  let partial = ""
  const receive = (chunk: string) => {
    if (chunk.includes("\n")) {
      input.pause()
    }
    let start = 0
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      const line = partial + chunk.slice(start, end)
      Queue.offerUnsafe(lines, line.endsWith("\r") ? line.slice(0, -1) : line)
      partial = ""
      start = end + 1
    }
    partial += chunk.slice(start)
  }
  const finish = () => {
    if (partial.length > 0) {
      Queue.offerUnsafe(lines, partial)
    }
    partial = ""
    Queue.endUnsafe(lines)
  }
  const outputClosed = () => closed.openUnsafe()
  // A failed pipe write calls both the write callback and the stream's error listener.
  output.on("error", outputClosed)
  input.setEncoding("utf8")
  input.pause()
  input.on("data", receive)
  input.once("end", finish)
  input.once("close", finish)
  if (input.readableEnded) {
    finish()
  }
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      input.pause()
      input.off("data", receive).off("end", finish).off("close", finish)
      // Node can emit the error on its next tick, after display has reported it and the scope has closed.
      setImmediate(() => output.off("error", outputClosed))
    }),
  )
  return {
    isTerminal: input.isTTY === true,
    readLine: Effect.suspend(() => {
      // Resume the pipe only when the prompt has consumed every line from the last chunk.
      if (Queue.sizeUnsafe(lines) === 0) {
        input.resume()
      }
      return Queue.take(lines).pipe(Effect.orElseSucceed(() => null))
    }),
    outputClosed: closed.await,
    isOutputClosed: Effect.sync(() => closed.isOpen()),
    // Ends the pending write and every later one, and lets the process exit without their text.
    abandon: Effect.sync(() => {
      commandOutput.abandoned = true
      release()
    }),
    // Terminal.display cannot be interrupted, which would hold a chat that ends while the reader of its output is stuck.
    // No fiber starts here, because that would give a pending signal an extra event-loop turn.
    write: (text: string) =>
      Effect.callback((resume) => {
        if (closed.isOpen() || commandOutput.abandoned) {
          resume(Effect.void)
          return
        }
        release = () => resume(Effect.void)
        output.write(text, (error) => resume(error ? Effect.asVoid(closed.open) : Effect.void))
      }),
  }
})
