import { describe, expect, it } from "@effect/vitest"
import { defineAgent, definePrompt, defineTool } from "@standardagents/spec"
import { ConfigProvider, Effect } from "effect"
import { z } from "zod"
import { ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { fromRegistry } from "#runtime/test/execution/config-snapshot-fixtures.ts"

// Quality review finding 1: a prompt's owners share its handoff entry, so its target is prepared for the entry once.
const defaultRunsAtStartup = (owners: number) => {
  let runs = 0
  const work = defineTool({
    description: "Work",
    args: z.object({
      label: z.string().default(() => {
        runs++
        return "label"
      }),
    }),
    execute: async (_state, args) => ok(args.label),
  })
  const owner = (index: number) =>
    defineAgent({ name: `owner-${index}`, sideA: { prompt: "assistant" }, sideB: { human: true } })
  const setup = {
    provider: new ScriptedProvider([]),
    tools: { work },
    prompt: { tools: [{ name: "target", env: { TARGET_LABEL: "entry label" } }] },
    agents: [
      defineAgent({
        name: "target",
        exposeAsTool: true,
        toolDescription: "Take over",
        sideA: { prompt: "target-work" },
        sideB: { human: true },
      }),
      ...Array.from({ length: owners - 1 }, (_, index) => owner(index + 2)),
    ],
    prompts: [
      definePrompt({
        name: "target-work",
        toolDescription: "Work",
        model: "scripted",
        prompt: "Work.",
        tools: ["work"],
      }),
    ],
  }
  return fromRegistry(
    "makeLayer",
    setup,
    ConfigProvider.fromEnvRecord({}),
    Effect.sync(() => runs),
  )
}

describe("registry contributions", () => {
  it.effect("runs a handoff target's schema default as often for three owners of its prompt as for one", () =>
    Effect.gen(function* () {
      const runs = yield* Effect.forEach([1, 2, 3], defaultRunsAtStartup, { concurrency: 1 })
      expect(runs[0]).toBeGreaterThan(0)
      expect(runs).toStrictEqual([runs[0], runs[0], runs[0]])
    }),
  )
})
