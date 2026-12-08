import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt } from "@standardagents/spec"
import { ConfigProvider, Effect, Layer } from "effect"
import { vi } from "vitest"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { cross } from "#runtime/execution/authority.ts"
import { originOf, synchronously } from "#runtime/execution/call-context.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { external } from "#runtime/store/model.ts"
import type { Thread } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { entries, fromRegistry } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const handoff = (value: string) => ({ name: "recipient", env: { ENTRY: value } })
const coldSetup = (births: string[]) => ({
  provider: new ScriptedProvider([]),
  agent: { env: { MARK: "first-agent" }, hooks: ["birth"] },
  prompt: { tools: [handoff("first-entry")] },
  agents: [
    defineAgent({ name: "other", env: { MARK: "other-agent" }, sideA: { prompt: "other" }, sideB: { human: true } }),
    defineAgent({
      name: "recipient",
      exposeAsTool: true,
      toolDescription: "Take over",
      env: { MARK: "target-agent" },
      sideA: { prompt: "target" },
      sideB: { human: true },
    }),
  ],
  prompts: [
    definePrompt({
      name: "other",
      toolDescription: "Route",
      model: "scripted",
      prompt: "Route.",
      tools: [handoff("other-entry")],
    }),
    definePrompt({
      name: "target",
      toolDescription: "Answer",
      model: "scripted",
      prompt: "Answer.",
      variables: [{ name: "TARGET_POLICY", type: "secret", required: false, description: "Recipient policy" }],
    }),
  ],
  hooks: [
    defineHook({
      id: "birth",
      hook: "after_thread_created",
      execute: async (s) => {
        births.push(s.threadId)
      },
    }),
  ],
})

const persisted = Effect.gen(function* persisted() {
  const store = yield* ThreadStore
  const threads: Thread[] = []
  for (const [agentId, prompt] of [
    ["assistant", null],
    ["other", null],
    ["recipient", null],
    ["recipient", "assistant"],
    ["recipient", "other"],
  ] as const) {
    const thread = yield* store.createThread({ agentId })
    if (prompt) {
      yield* store.setAgent(thread.id, agentId, {}, external, { prompt, tool: "recipient" })
    }
    yield* store.setEnv(thread.id, "TARGET_POLICY", `row-${agentId}-${prompt ?? "alone"}`, "text", external)
    threads.push(thread)
  }
  const removed = yield* store.createThread({ agentId: "removed" })
  yield* store.setEnv(removed.id, "TARGET_POLICY", "unclassified-removed-row", "text", external)
  return { threads, removed }
})

const firstWrite = (prior: Effect.Success<typeof persisted>) =>
  Effect.gen(function* firstWrite() {
    const { removed, threads } = prior
    // Only the unregistered target is visited before the write. All five registered identities belong to its chain.
    const [source, ...others] = threads
    expect.assert(source)
    const authority = yield* cross(
      {
        threadId: source.id,
        origin: external,
        secrets: new Set(),
        names: new Set(),
        chain: others.map((t) => ({ threadId: t.id, origin: external })),
      },
      removed
    )
    const store = yield* ThreadStore
    const origin = originOf(authority)
    expect.assert(origin.kind === "handle" && origin.fullSet)
    const { fullSet } = origin
    let classified: string[] = []
    const resolve = vi.spyOn(yield* Registry, "resolve")
    try {
      yield* synchronously(
        authority,
        store.setValue(removed.id, "committed", true, {
          ...origin,
          fullSet: (sql) =>
            Effect.tap(fullSet(sql), (values) =>
              Effect.sync(() => {
                classified = [...values].sort()
              })
            ),
        })
      )
      expect(resolve.mock.calls.filter(([kind]) => kind === "prompt" || kind === "model")).toStrictEqual([])
    } finally {
      resolve.mockRestore()
    }
    expect(yield* store.getValue(removed.id, "committed")).toBe(true)
    expect(classified).toStrictEqual(
      [
        "first-agent",
        "other-agent",
        "target-agent",
        "first-entry",
        "other-entry",
        "row-recipient-alone",
        "row-recipient-assistant",
        "row-recipient-other",
      ].sort()
    )
  })

for (const entry of entries) {
  describe(entry, () => {
    it.effect("the first write classifies every plain and handoff identity in one commit", () =>
      Effect.gen(function* () {
        const database = yield* Layer.build(inMemory)
        const prior = yield* Effect.provide(persisted, database)
        const births: string[] = []
        const config = ConfigProvider.make((path) =>
          path.includes("TARGET_POLICY") ? Effect.promise(async () => undefined) : Effect.undefined
        )
        yield* fromRegistry(
          entry,
          coldSetup(births),
          config,
          Effect.gen(function* () {
            yield* firstWrite(prior)
            expect(births).toStrictEqual([])
            const root = yield* createThread("assistant")
            expect(births).toStrictEqual([root.id])
          }),
          Layer.succeedContext(database)
        )
      })
    )
  })
}
