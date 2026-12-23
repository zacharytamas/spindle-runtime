import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive, platformName } from "#platform"
import { failure } from "#runtime/invocation/result.ts"
import { shell } from "#runtime/test/cli/chat-process.ts"
import { setup } from "#runtime/test/cli/processes.ts"

const probe = new URL("../../scripts/failed-fork-probe.ts", import.meta.url).pathname

it.live("answers with a failure when the host has no descriptor left for a worker", () =>
  Effect.gen(function* () {
    const { gate } = yield* setup
    const script = `ulimit -n 256; exec ${platformName} --conditions=spindle-source ${probe}`
    const host = yield* shell(gate, script, [])
    expect(yield* host.exit, host.err()).toBe(0)
    expect(JSON.parse(host.out())).toStrictEqual(failure("failed"))
  }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
)
