import { expect, it } from "@effect/vitest"
import { definePrompt } from "@standardagents/spec"
import { Effect } from "effect"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

// Secrets design: redaction learns every prompt's secret defaults, so a prompt that fails setup by its definitions
// still masks its defaults wherever they appear.
it.effect("a prompt that fails the required-tools setup check still teaches redaction its secret default", () => {
  const marker = "fixture-canary-61e23"
  const base = treeSetup()
  const layer = makeLayer({
    ...base.setup,
    prompts: (base.setup.prompts ?? []).map((prompt) =>
      prompt.name === "asker"
        ? definePrompt({
            ...prompt,
            toolChoice: "required",
            tools: [],
            env: { FIXTURE_KEY: marker },
            variables: [{ name: "FIXTURE_KEY", type: "secret", description: "Test fixture", required: false }],
          })
        : prompt,
    ),
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* sendMessage(id, `ticket ${marker}`)
    expect(base.providers.lead.requests).toHaveLength(1)
    const message = base.providers.lead.requests[0]?.messages.find((m) => m.role === "user")
    expect(message?.content).toBe("ticket [redacted]")
  }).pipe(Effect.provide(layer))
})
