import { defineAgent, defineHook, definePrompt, defineTool, type ThreadState } from "@standardagents/spec"
import { describe, expect, it } from "vitest"
import { ScriptedProvider } from "../../../conformance/src/ScriptedProvider.ts"
import { promptAgent, usingDirectPeer } from "../../../conformance/src/scenarios/direct-execution/fixtures.ts"
import { handlerOf, usingHandlerPeer } from "../../../conformance/src/scenarios/handlers/fixtures.ts"
import { gate, ok } from "../../../conformance/src/scenarios/harness.ts"
import { spindleDriver } from "../spindle-driver.ts"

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
        expect(await owner.send(thread, "go")).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(helperProvider.requests).toHaveLength(1)
        const [system, ...chat] = helperProvider.requests[0]?.messages ?? []
        expect(system).toEqual({ role: "system", content: `Helper region: ${helperRegion}` })
        expect(chat).toContainEqual(expect.objectContaining({ role: "tool", content: "region=[redacted]" }))
        const requests = [...callerProvider.requests, ...helperProvider.requests]
        expect(requests).toHaveLength(3)
        for (const request of requests) expect(JSON.stringify(request)).not.toContain(callerSecret)
        const stored = await peer.messages(thread)
        expect(JSON.stringify(stored)).not.toContain(callerSecret)
        expect(stored.at(-1)?.content).toBe("helper done")
      },
    )
  })
})

describe("a handler receives the stored message at the delivered position", () => {
  it("a queued inbound message edited before delivery arrives edited, and one deleted before delivery never arrives", async () => {
    const received: Array<string | null> = []
    await usingHandlerPeer(
      spindleDriver,
      {
        sideA: { handler: "receiver" },
        sideB: { human: true },
        handlers: { receiver: handlerOf(async (_state, message) => void received.push(message.content)) },
        hooks: [
          defineHook({
            hook: "after_create_message",
            id: "revise_before_delivery",
            execute: async (state, message) => {
              if (message.content === "edit-me") await state.updateMessage(message.id, { content: "edited" })
              if (message.content === "delete-me") await state.deleteMessage(message.id)
            },
          }),
        ],
        agent: { hooks: ["revise_before_delivery"] },
      },
      async (owner, thread, peer) => {
        await owner.send(thread, "edit-me")
        await owner.send(thread, "delete-me")
        expect(received).toEqual(["edited"])
        expect((await peer.messages(thread)).map((message) => message.content)).toEqual(["edited"])
      },
    )
  })

  it("a buffered peer message edited before delivery arrives edited, and one deleted before delivery never arrives", async () => {
    const received: Array<string | null> = []
    const ids: Record<string, string> = {}
    const firstSeen = gate()
    const resume = gate()
    const writer = handlerOf(async (state) => {
      for (const content of ["first", "edit-me", "delete-me"])
        ids[content] = (await state.injectMessage({ role: "assistant", content })).id
    })
    const reader = handlerOf(async (_state, message) => {
      received.push(message.content)
      if (message.content === "first") {
        firstSeen.release()
        await resume.opened
      }
    })
    await usingHandlerPeer(
      spindleDriver,
      { sideA: { handler: "writer" }, sideB: { handler: "reader" }, handlers: { writer, reader } },
      async (owner, thread) => {
        const sent = owner.send(thread, "go")
        try {
          await firstSeen.opened
          const rest = await owner.state(thread)
          await rest.updateMessage(ids["edit-me"] ?? "", { content: "edited" })
          await rest.deleteMessage(ids["delete-me"] ?? "")
        } finally {
          resume.release()
        }
        expect(await sent).toMatchObject({ status: "idle", reason: "handler_idle" })
        expect(received).toEqual(["first", "edited"])
      },
    )
  })
})
