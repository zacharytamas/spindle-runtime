import { openSync } from "node:fs"
import { Clock, Effect } from "effect"
import { describeInWorker } from "#platform"

// Asks for a worker once this process has no free descriptor, and prints the answer. The test lowers the limit first.
const tool = { project: "/", agent: "none", input: "message", completion: "reply" } as const
const describe = (nanoseconds: bigint) =>
  Effect.runPromise(
    Effect.flatMap(Clock.monotonicTimeNanos, (now) => describeInWorker({ alias: "none", tool }, now + nanoseconds)),
  )

// A call past its deadline loads the host's modules, and an empty write opens standard output.
await describe(0n)
process.stdout.write("")
try {
  while (openSync("/dev/null", "r") > 0) {
    // Take every descriptor.
  }
} catch {
  // The limit is reached.
}
process.stdout.write(JSON.stringify(await describe(5_000_000_000n)))
