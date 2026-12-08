import { Effect, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { expect } from "vitest"
import { platformName } from "#platform"
import { direct, fromFile } from "#runtime/test/store/sealed-fixtures.ts"

export const peer = new URL("sealed-peer.ts", import.meta.url).pathname

export const launch = (runtime: string, script: string, args: readonly string[], key?: string, file?: string) =>
  Effect.gen(function* launch() {
    const child = yield* ChildProcess.make(runtime, ["--conditions=spindle-source", script, ...args], {
      extendEnv: true,
      env: { [direct]: key, [fromFile]: file, NODE_NO_WARNINGS: "1" },
    })
    return yield* Effect.all(
      {
        code: child.exitCode.pipe(Effect.map(Number)),
        out: Stream.mkString(Stream.decodeText(child.stdout)),
        err: Stream.mkString(Stream.decodeText(child.stderr)),
      },
      { concurrency: 3 }
    )
  }).pipe(Effect.scoped)

export const callPeer = (args: readonly string[], key?: string, runtime: string = platformName) =>
  Effect.gen(function* callPeer() {
    const result = yield* launch(runtime, peer, args, key)
    expect(result.code, result.err).toBe(0)
    return JSON.parse(result.out)
  })

// Bun's test runner can prepend a "node" shim to PATH. Verify the binary before asking it to open the file.
export const otherRuntime = Effect.gen(function* otherRuntime() {
  if (platformName === "node") {
    return "bun"
  }
  const spawner = yield* ChildProcessSpawner
  const paths = yield* spawner.string(ChildProcess.make("which", ["-a", "node"]))
  for (const executable of paths.trim().split(/\r?\n/)) {
    const identity = yield* spawner.string(
      ChildProcess.make(executable, ["-p", "process.versions.bun ? 'bun' : 'node'"])
    )
    if (identity.trim() === "node") {
      return executable
    }
  }
  return yield* Effect.die(new Error("Cross-platform encryption tests require a Node executable on PATH"))
})
