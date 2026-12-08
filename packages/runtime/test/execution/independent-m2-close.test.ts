import { defineAgent, definePrompt, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { describe, expect, it } from "vitest"
import { promptAgent, usingDirectPeer } from "#conformance/scenarios/direct-execution/fixtures.ts"
import { ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { spindleDriver } from "#runtime/test/spindle-driver.ts"

describe("a queued agent prepares with its own variable declarations", () => {
  it("a helper queued by runAgent interpolates its text REGION while the caller's secret REGION stays masked", async () => {
    const callerSecret = "caller-region-secret-5f1c9a"
    const helperRegion = "eu-west-helper"
    const handOff = defineTool({
      description: "Reads the caller's REGION and queues the helper agent",
      execute: async (state: ThreadState) => {
        const region = await state.env("REGION")
        await state.runAgent("helper")
        return ok(`region=${region ?? ""}`)
      },
    })
    const callerProvider = new ScriptedProvider([
      { toolCalls: [{ id: "c1", name: "hand_off", arguments: {} }] },
      { text: "caller done" },
    ])
    const helperProvider = new ScriptedProvider([{ text: "helper done" }])
    const helper = promptAgent("helper", helperProvider)
    await usingDirectPeer(
      spindleDriver,
      {
        provider: callerProvider,
        tools: { hand_off: handOff },
        agent: { env: { REGION: callerSecret } },
        prompts: [
          definePrompt({
            name: "assistant",
            toolDescription: "Caller prompt",
            model: "scripted",
            prompt: "Caller prompt.",
            tools: ["hand_off"],
            variables: [{ name: "REGION", type: "secret", required: false, description: "Caller credential" }],
          }),
          definePrompt({
            ...helper.prompt,
            prompt: [
              { type: "text", content: "Helper region: " },
              { type: "env", property: "REGION" },
            ],
            variables: [{ name: "REGION", type: "text", required: false, description: "Helper region" }],
          }),
        ],
        models: [helper.model],
        agents: [defineAgent({ ...helper.agent, env: { REGION: helperRegion } })],
      },
      async (owner, thread, peer) => {
        await expect(owner.send(thread, "go")).resolves.toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(helperProvider.requests).toHaveLength(1)
        const [system, ...chat] = helperProvider.requests[0]?.messages ?? []
        expect(system).toStrictEqual({ role: "system", content: `Helper region: ${helperRegion}` })
        expect(chat).toContainEqual(expect.objectContaining({ role: "tool", content: "region=[redacted]" }))
        const requests = [...callerProvider.requests, ...helperProvider.requests]
        expect(requests).toHaveLength(3)
        for (const request of requests) {
          expect(JSON.stringify(request)).not.toContain(callerSecret)
        }
        const stored = await peer.messages(thread)
        expect(JSON.stringify(stored)).not.toContain(callerSecret)
        expect(stored.at(-1)?.content).toBe("helper done")
      },
    )
  })
})
