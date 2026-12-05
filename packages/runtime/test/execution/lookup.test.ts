import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import { classify } from "#runtime/execution/call-context.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { handoffEntryEnv } from "#runtime/execution/prepare-sides.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import {
  assignedAgent,
  isAgentTool,
  isPromptTool,
  loadAgent,
  lookup,
  lookupAssignedRaw,
  lookupRaw,
  prepareSideValue,
} from "#runtime/execution/turn.ts"
import type { Definition, Kind, Package } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { definitionIndex } from "#runtime/registry/resolve.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const registryLayer = (definitions: ReadonlyArray<Definition>, packages: ReadonlyArray<Package> = []) =>
  Layer.succeed(Registry, {
    root: "/test",
    definitions,
    packages,
    issues: [],
    ...definitionIndex(definitions, packages, []),
  })

const def = (kind: Kind, name: string, value: unknown, owner?: Package): Definition => ({
  kind,
  name,
  qualifiedName: owner === undefined ? name : `${owner.signature.packageId}/${name}`,
  package: owner,
  file: owner?.file ?? `agents/${kind}s/${name}.ts`,
  path: "",
  value,
})

const unloaded = (kind: Kind, name: string): Definition => ({
  kind,
  name,
  qualifiedName: name,
  package: undefined,
  file: `agents/${kind}s/${name}.ts`,
  path: "",
})

const dummyProvider = (() => {
  throw new Error("unused")
}) as unknown as Parameters<typeof defineModel>[0]["provider"]

describe("lookup", () => {
  it.effect("validates agent, prompt, and model shapes while preserving registry definition identity", () =>
    Effect.gen(function* () {
      const validAgent = def(
        "agent",
        "good",
        defineAgent({ name: "good", sideA: { prompt: "good" }, sideB: { human: true } }),
      )
      const validPrompt = def(
        "prompt",
        "good",
        definePrompt({ name: "good", toolDescription: "Good", model: "good", prompt: "Hi." }),
      )
      const validModel = def("model", "good", defineModel({ name: "good", model: "m1", provider: dummyProvider }))
      const validHandler = def("handler", "good", defineHandler({ execute: async () => {} }))
      const validTool = def(
        "tool",
        "good",
        defineTool({ description: "Good", args: null, execute: async () => ({ status: "success", result: "ok" }) }),
      )

      const layer = registryLayer([
        validAgent,
        validPrompt,
        validModel,
        validHandler,
        validTool,
        def("agent", "null_agent", null),
        def("agent", "primitive_agent", "not an agent"),
        def("agent", "missing_sides", { name: "missing_sides" }),
        def("prompt", "null_prompt", null),
        def("prompt", "missing_model", { name: "missing_model", prompt: "Hi." }),
        def("prompt", "missing_content", { name: "missing_content", model: "good" }),
        def("model", "null_model", null),
        def("model", "missing_provider", { name: "missing_provider", model: "m1" }),
        unloaded("agent", "unloaded_agent"),
      ])

      yield* Effect.gen(function* () {
        expect(yield* lookup("agent", "good", undefined)).toBe(validAgent)
        expect(yield* lookup("prompt", "good", undefined)).toBe(validPrompt)
        expect(yield* lookup("model", "good", undefined)).toBe(validModel)
        expect(yield* lookup("handler", "good", undefined)).toBe(validHandler)
        expect(yield* lookup("tool", "good", undefined)).toBe(validTool)

        expect(yield* lookup("agent", "null_agent", undefined)).toBeUndefined()
        expect(yield* lookup("agent", "primitive_agent", undefined)).toBeUndefined()
        expect(yield* lookup("agent", "missing_sides", undefined)).toBeUndefined()
        expect(yield* lookup("agent", "unloaded_agent", undefined)).toBeUndefined()

        expect(yield* lookup("prompt", "null_prompt", undefined)).toBeUndefined()
        expect(yield* lookup("prompt", "missing_model", undefined)).toBeUndefined()
        expect(yield* lookup("prompt", "missing_content", undefined)).toBeUndefined()

        expect(yield* lookup("model", "null_model", undefined)).toBeUndefined()
        expect(yield* lookup("model", "missing_provider", undefined)).toBeUndefined()

        expect(isAgentTool(validAgent)).toBe(true)
        expect(isAgentTool(def("agent", "bad", null))).toBe(false)
        expect(isPromptTool(validPrompt)).toBe(true)
        expect(isPromptTool(def("prompt", "bad", { name: "bad" }))).toBe(false)
      }).pipe(Effect.provide(layer))
    }),
  )

  it.effect("distinguishes missing definitions from malformed definitions in SetupError reporting", () =>
    Effect.gen(function* () {
      const emptyBacking = def("agent", "empty_backing", {
        name: "empty_backing",
        sideA: {},
        sideB: { human: true },
      })
      const oneSide = def("agent", "one_side", {
        name: "one_side",
        sideA: { prompt: "good" },
      })
      const nullAgent = def("agent", "null_agent", null)
      const unbrandedAgent = def(
        "agent",
        "with_unbranded",
        defineAgent({ name: "with_unbranded", sideA: { handler: "plain" }, sideB: { human: true } }),
      )
      const plainHandler = def("handler", "plain", { execute: async () => {} })
      const badPromptAgent = def(
        "agent",
        "with_bad_prompt",
        defineAgent({ name: "with_bad_prompt", sideA: { prompt: "bad_prompt" }, sideB: { human: true } }),
      )
      const badPrompt = def("prompt", "bad_prompt", { name: "bad_prompt", prompt: "Hi." })
      const badModelAgent = def(
        "agent",
        "with_bad_model",
        defineAgent({ name: "with_bad_model", sideA: { prompt: "uses_bad_model" }, sideB: { human: true } }),
      )
      const usesBadModel = def(
        "prompt",
        "uses_bad_model",
        definePrompt({ name: "uses_bad_model", toolDescription: "Bad model", model: "bad_model", prompt: "Hi." }),
      )
      const badModel = def("model", "bad_model", { name: "bad_model", model: "m1" })

      const layer = registryLayer([
        emptyBacking,
        oneSide,
        nullAgent,
        unbrandedAgent,
        plainHandler,
        badPromptAgent,
        badPrompt,
        badModelAgent,
        usesBadModel,
        badModel,
      ])

      yield* Effect.gen(function* () {
        expect((yield* Effect.flip(loadAgent("absent"))).message).toBe("No agent named absent is defined")
        expect((yield* Effect.flip(loadAgent("empty_backing"))).message).toBe(
          "Agent empty_backing must define a backing for both sides",
        )
        expect((yield* Effect.flip(loadAgent("one_side"))).message).toBe(
          "Agent one_side must define a backing for both sides",
        )
        expect((yield* Effect.flip(loadAgent("null_agent"))).message).toBe(
          "Agent null_agent is not a valid agent definition",
        )

        const loadedHandlerAgent = yield* loadAgent("with_unbranded")
        expect((yield* Effect.flip(prepareSideValue(loadedHandlerAgent, "a"))).message).toBe(
          "Agent with_unbranded needs a handler defined with defineHandler() for plain",
        )

        const loadedPromptAgent = yield* loadAgent("with_bad_prompt")
        expect((yield* Effect.flip(prepareSideValue(loadedPromptAgent, "a"))).message).toBe(
          "Prompt bad_prompt is not a valid prompt definition",
        )

        const loadedModelAgent = yield* loadAgent("with_bad_model")
        expect((yield* Effect.flip(prepareSideValue(loadedModelAgent, "a"))).message).toBe(
          "Model bad_model is not a valid model definition",
        )

        // lookupRaw retains loaded values regardless of shape so ThreadState.load* stays consistent with get*Names.
        expect(yield* lookupRaw("agent", "one_side", undefined)).toBe(oneSide)
        expect(yield* lookupRaw("prompt", "bad_prompt", undefined)).toBe(badPrompt)
        expect(yield* lookupRaw("model", "bad_model", undefined)).toBe(badModel)
      }).pipe(Effect.provide(layer))
    }),
  )

  it.effect("assignedAgent and lookupAssignedRaw resolve packed internal definitions in their own namespace", () =>
    Effect.gen(function* () {
      const pkg: Package = {
        signature: { packageId: "pack-x", version: "1.0.0", source: "npm", packedAt: 0 },
        entryAgents: [],
        file: "node_modules/pack-x/index.js",
        manifestFile: "node_modules/pack-x/package.json",
        manifest: {},
        meta: {},
      }
      const hiddenAgent = def(
        "agent",
        "internal_agent",
        defineAgent({ name: "internal_agent", sideA: { prompt: "internal" }, sideB: { human: true } }),
        pkg,
      )
      const badAgent = def("agent", "broken_agent", { name: "broken_agent" }, pkg)
      const hiddenPrompt = def(
        "prompt",
        "internal",
        definePrompt({ name: "internal", toolDescription: "Internal", model: "m", prompt: "Hi." }),
        pkg,
      )

      yield* Effect.gen(function* () {
        expect(yield* lookup("agent", "pack-x/internal_agent", undefined)).toBeUndefined()
        expect(yield* assignedAgent("pack-x/internal_agent")).toBe(hiddenAgent)
        expect(yield* assignedAgent("pack-x/broken_agent")).toBeUndefined()
        expect(yield* lookupAssignedRaw("prompt", "pack-x/internal")).toBe(hiddenPrompt)
      }).pipe(Effect.provide(registryLayer([hiddenAgent, badAgent, hiddenPrompt], [pkg])))
    }),
  )

  it.effect(
    "handoffEntryEnv recovers entry env even if the originating prompt lost execution fields or collides with a malformed prompt",
    () =>
      Effect.gen(function* () {
        const targetAgent = def(
          "agent",
          "billing",
          defineAgent({
            name: "billing",
            exposeAsTool: true,
            toolDescription: "Transfer to billing",
            sideA: { prompt: "worker" },
            sideB: { human: true },
          }),
        )
        const collidingMalformedPrompt = def("prompt", "billing", { name: "billing" })
        const originatingPrompt = def("prompt", "router", {
          name: "router",
          tools: [{ name: "billing", env: { QUEUE: "billing-public" } }],
        })

        yield* Effect.gen(function* () {
          const env = yield* handoffEntryEnv(
            { id: "t1", agentId: "billing", handoffEntry: { prompt: "router", tool: "billing" } },
            "billing",
          )
          expect(env).toEqual({ QUEUE: "billing-public" })
        }).pipe(Effect.provide(registryLayer([targetAgent, collidingMalformedPrompt, originatingPrompt])))
      }),
  )

  it.effect(
    "learnRegistrySecrets still learns secret defaults from malformed standalone prompts and one-sided agents",
    () =>
      Effect.gen(function* () {
        const validPrompt = def(
          "prompt",
          "valid_prompt",
          definePrompt({ name: "valid_prompt", toolDescription: "Valid", model: "m", prompt: "Hi." }),
        )
        const validModel = def("model", "m", defineModel({ name: "m", model: "m1", provider: dummyProvider }))
        const validAgent = def(
          "agent",
          "valid_agent",
          defineAgent({ name: "valid_agent", sideA: { prompt: "valid_prompt" }, sideB: { human: true } }),
        )
        const malformedStandalonePrompt = def("prompt", "broken_prompt", {
          name: "broken_prompt",
          model: "m",
          env: { PROMPT_ONLY_SECRET: "standalone-prompt-secret" },
        })
        const oneSidedAgent = def("agent", "half_agent", {
          name: "half_agent",
          sideA: { prompt: "valid_prompt" },
          env: { HALF_AGENT_SECRET: "half-agent-secret" },
        })

        const learned = newSecrets()
        yield* learnRegistrySecrets(learned).pipe(
          Effect.provide(
            registryLayer([validAgent, validPrompt, validModel, malformedStandalonePrompt, oneSidedAgent]),
          ),
        )
        expect(learned.values.has("standalone-prompt-secret")).toBe(true)
        expect(learned.values.has("half-agent-secret")).toBe(true)
      }),
  )

  it.effect("classify preserves secret declarations on malformed agents, prompts, and models", () =>
    Effect.gen(function* () {
      const providerWithSecretSlot = Object.assign(
        () => {
          throw new Error("unused")
        },
        {
          configSlots: {
            apiKey: { type: "secret", defaultEnv: "PROVIDER_SLOT_SECRET", required: false },
          },
        },
      )
      const oneSidedAgent = def("agent", "half_agent", {
        name: "half_agent",
        sideA: { prompt: "missing_model_prompt" },
        env: { AGENT_DEFAULT_SECRET: "agent-default-canary" },
      })
      const missingModelPrompt = def("prompt", "missing_model_prompt", {
        name: "missing_model_prompt",
        model: "missing_id_model",
        tools: ["nested_missing_model"],
        variables: [{ name: "TARGET_SECRET", type: "secret", required: false, description: "Secret" }],
      })
      const missingIdModel = def("model", "missing_id_model", {
        name: "missing_id_model",
        provider: providerWithSecretSlot,
      })
      const nestedMissingModel = def("prompt", "nested_missing_model", {
        name: "nested_missing_model",
        prompt: "Nested.",
        variables: [{ name: "NESTED_SECRET", type: "secret", required: false, description: "Nested secret" }],
      })

      const layer = Layer.merge(
        registryLayer([oneSidedAgent, missingModelPrompt, missingIdModel, nestedMissingModel]),
        inMemory,
      )

      yield* Effect.gen(function* () {
        const store = yield* ThreadStore
        const thread = yield* store.createThread({ agentId: "half_agent" })
        yield* store.setEnv(thread.id, "TARGET_SECRET", "target-secret-canary", "text", external)
        yield* store.setEnv(thread.id, "NESTED_SECRET", "nested-secret-canary", "text", external)
        yield* store.setEnv(thread.id, "PROVIDER_SLOT_SECRET", "provider-slot-canary", "text", external)

        const classified = yield* classify(thread, new Set())
        expect(classified.secrets.names.has("TARGET_SECRET")).toBe(true)
        expect(classified.secrets.names.has("PROVIDER_SLOT_SECRET")).toBe(true)
        expect(classified.secrets.values.has("target-secret-canary")).toBe(true)
        expect(classified.secrets.values.has("nested-secret-canary")).toBe(true)
        expect(classified.secrets.values.has("provider-slot-canary")).toBe(true)
        expect(classified.secrets.values.has("agent-default-canary")).toBe(true)
        expect(classified.env).toEqual({ AGENT_DEFAULT_SECRET: "agent-default-canary" })
      }).pipe(Effect.provide(layer))
    }),
  )
})
