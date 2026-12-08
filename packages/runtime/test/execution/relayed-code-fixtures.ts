import { defineAgent } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { expect } from "vitest"
import type { gate } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { main, spawn } from "#runtime/test/cli/processes.ts"
import { childHandle } from "#runtime/test/execution/tree-fixtures.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"

export function withAgentHooks(setup: ExtendedSetup, hooks: Record<string, string[]>): ExtendedSetup {
  return {
    ...setup,
    agents: (setup.agents ?? []).map((agent) => {
      const bindings = hooks[agent.name]
      return bindings ? defineAgent({ ...agent, hooks: bindings }) : agent
    }),
  }
}

// A refused call must surface immediately, even when it never reaches the code that releases the gate.
export async function reached(point: ReturnType<typeof gate>, pending: Promise<unknown>, name: string) {
  const outcome = await Promise.race([
    point.opened.then(() => "entered"),
    pending.then((value) => ({ returned: value })),
  ])
  expect(outcome, typeof outcome === "string" ? name : `${name}: ${JSON.stringify(outcome.returned)}`).toBe("entered")
}

export const recover = (filename: string, id: string) =>
  Effect.gen(function* recover() {
    const peer = yield* spawn(filename.slice(0, filename.lastIndexOf("/")), main, [
      "recover",
      id,
      "--force",
      "--db",
      filename,
    ]).pipe(Effect.provide(PlatformLive))
    expect(yield* peer.exit, peer.err.join("\n")).toBe(0)
  })

export function firstChild(state: ThreadState) {
  const [entry] = state.children
  expect.assert(entry, "expected the seeded child")
  return childHandle(state, entry.reference)
}
