import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { ok } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { ScriptStep } from "#conformance/ScriptedProvider.ts"

const question = z.object({ id: z.string(), prompt: z.string() })

export const interactiveSetup = (steps: readonly ScriptStep[]) => {
  const provider = new ScriptedProvider(steps)
  const setup: Setup = {
    provider,
    side: { stopTool: "ask_caller", stopToolResponseProperty: "turn" },
    tools: {
      ask_caller: defineTool({
        description: "Ask the caller one batch of questions",
        args: z.object({
          questions: z.array(question),
          progress: z.string().optional(),
          result: z.record(z.string(), z.unknown()).optional(),
        }),
        execute: async (_state, turn) => ok(JSON.stringify({ turn })),
      }),
      finish: defineTool({
        description: "Close the session with the final result",
        args: z.object({ result: z.record(z.string(), z.unknown()) }),
        execute: async (state, { result }) => {
          await state.stopSession({ result: JSON.stringify(result) })
          return ok("done")
        },
      }),
    },
  }
  return { provider, setup }
}
