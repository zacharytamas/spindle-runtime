import { describe, expect, it } from "@effect/vitest"
import { defineAgent, definePrompt } from "@standardagents/spec"
import { ConfigProvider, Effect } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { cross } from "#runtime/execution/authority.ts"
import { originOf, synchronously } from "#runtime/execution/call-context.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import type { Thread } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { fromRegistry } from "#runtime/test/execution/config-snapshot-fixtures.ts"

// Audit fix round 1, P1: a stored agent name may be any spelling the registry accepts, such as `/assistant`.
const label = { name: "PROJECT_LABEL", type: "secret", required: false, description: "Label" } as const
// Quality review finding 4: only the handoff entry declares this value, so only a handoff identity classifies it.
const entryOnly = "entry-only-handoff-label"
const setup = {
  provider: new ScriptedProvider([]),
  prompt: { variables: [label], tools: [{ name: "recipient", env: { HANDOFF_LABEL: entryOnly } }] },
  agents: [
    defineAgent({
      name: "recipient",
      exposeAsTool: true,
      toolDescription: "Take over",
      sideA: { prompt: "target" },
      sideB: { human: true },
    }),
  ],
  prompts: [
    definePrompt({
      name: "target",
      toolDescription: "Answer",
      model: "scripted",
      prompt: "Answer.",
      variables: [label],
    }),
  ],
}

// The full set a relayed receipt reads for a thread that holds an inert text row its agent declares secret.
const receiptSet = (thread: Thread) =>
  Effect.gen(function* receiptSet() {
    const store = yield* ThreadStore
    yield* store.setEnv(thread.id, "PROJECT_LABEL", "inert-project-label", "text", external)
    const caller = yield* store.createThread({ agentId: "assistant" })
    const authority = yield* cross(
      { threadId: caller.id, origin: external, secrets: new Set(), names: new Set(), chain: [] },
      yield* store.getThread(thread.id)
    )
    const full = yield* synchronously(
      authority,
      RunStore.use((runs) => runs.fullSet(originOf(authority)))
    )
    return [...full].sort()
  })

// A handoff thread already stored with these spellings of its agent and its entry's prompt.
const handedOff = (agentId: string, prompt: string) =>
  Effect.gen(function* handedOff() {
    const store = yield* ThreadStore
    const thread = yield* store.createThread({ agentId })
    yield* store.setAgent(thread.id, agentId, {}, external, { prompt, tool: "recipient" })
    return thread
  })

describe("stored alias identities", () => {
  it.effect(
    "a root created under an alias classifies its agent's declared row on a receipt as the canonical does",
    () =>
      fromRegistry(
        "makeLayer",
        setup,
        ConfigProvider.fromEnvRecord({}),
        Effect.gen(function* () {
          const canonical = yield* receiptSet(yield* createThread("assistant"))
          expect(canonical).toContain("inert-project-label")
          expect(yield* receiptSet(yield* createThread("/assistant"))).toStrictEqual(canonical)
          expect(yield* receiptSet(yield* createThread("recipient"))).not.toContain(entryOnly)
          const handoff = yield* receiptSet(yield* handedOff("recipient", "assistant"))
          expect(handoff).toStrictEqual(expect.arrayContaining(["inert-project-label", entryOnly]))
          const aliased = yield* receiptSet(yield* handedOff("/recipient", "/assistant"))
          expect(aliased).toContain(entryOnly)
          expect(aliased).toStrictEqual(handoff)
        })
      )
  )
})
