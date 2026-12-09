import { describe, expect, it } from "@effect/vitest"
import { definePrompt, defineTool } from "@standardagents/spec"
import { Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { LiveFrames } from "#runtime/execution/live.ts"
import type { LiveSink } from "#runtime/execution/live.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

describe("tool_call_done events", () => {
  it.effect("announces a nested call that a prompt deadline cuts off once, as an error", () => {
    const entered = gate()
    const release = gate()
    const done: unknown[] = []
    const sink: LiveSink = {
      live: true,
      publish: () => Effect.void,
      event: () => undefined,
      announce: (_threadId, event) =>
        Effect.sync(() => {
          if (event.eventType === "tool_call_done") {
            done.push(event.data)
          }
        }),
      flush: () => Effect.void,
    }
    const slow = defineTool({
      description: "Waits past the deadline",
      execute: async () => {
        entered.release()
        await release.opened
        return ok("late")
      },
    })
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const sent = yield* Effect.forkChild(sendMessage(thread.id, "start"))
      yield* Effect.promise(() => entered.opened)
      yield* TestClock.adjust("50 millis")
      yield* Fiber.join(sent)
      expect(done).toEqual([
        { id: "inner", name: "slow", status: "error" },
        { id: "outer", name: "worker", status: "error" },
      ])
    }).pipe(
      Effect.ensuring(Effect.sync(release.release)),
      Effect.provide(
        makeLayer(
          {
            provider: new ScriptedProvider([
              { toolCalls: [{ id: "outer", name: "worker", arguments: {} }] },
              { toolCalls: [{ id: "inner", name: "slow", arguments: {} }] },
              { text: "finish" },
            ]),
            prompt: { tools: ["worker"] },
            prompts: [
              definePrompt({
                name: "worker",
                model: "scripted",
                prompt: "answer",
                toolDescription: "Nested worker",
                tools: ["slow"],
              }),
            ],
            tools: { slow },
          },
          { toolTimeout: (name) => (name === "worker" ? Duration.millis(50) : undefined) },
        ),
      ),
      Effect.provideService(LiveFrames, sink),
    )
  })
})
