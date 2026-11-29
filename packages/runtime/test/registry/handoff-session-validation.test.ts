import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import { Effect } from "effect"
import type { Project } from "../../../conformance/src/RuntimeDriver.ts"
import { ScriptedProvider } from "../../../conformance/src/ScriptedProvider.ts"
import { ok } from "../../../conformance/src/scenarios/harness.ts"
import type { Issue } from "../../src/registry/definition.ts"
import { validate } from "../../src/registry/validate.ts"
import { registryOf } from "../spindle-driver.ts"

const dummyModel = () =>
  defineModel({
    name: "conversational",
    provider: new ScriptedProvider([]).factory,
    model: "test-v1",
  })

const errorsOf = (issues: ReadonlyArray<Issue>) => issues.filter((issue) => issue.severity === "error")

describe("Handoff and session tool validation (M2b-4)", () => {
  it.effect(
    "rejects sessionStop, sessionFail, and sessionStatus qualified by a missing package while accepting local and installed qualified names",
    () => {
      const proj = {
        models: [dummyModel()],
        tools: {
          approve: defineTool({ description: "Local approve", execute: async () => ok("ok") }),
          reject: defineTool({ description: "Local reject", execute: async () => ok("ok") }),
          publish: defineTool({ description: "Local status", execute: async () => ok("ok") }),
        },
        prompts: [
          definePrompt({
            name: "finisher",
            toolDescription: "Finisher prompt",
            model: "conversational",
            prompt: "Finish work.",
            tools: ["approve", "reject", "publish"],
          }),
        ],
        agents: [
          defineAgent({
            name: "local_bindings",
            sideA: {
              prompt: "finisher",
              sessionStop: { name: "approve", messageProperty: "summary" },
              sessionFail: { name: "reject", messageProperty: "reason" },
              sessionStatus: { name: "publish", messageProperty: "status" },
            },
            sideB: { human: true },
          }),
          {
            ...defineAgent({ name: "bad_backing", sideA: { prompt: "finisher" }, sideB: { human: true } }),
            sideB: { human: true, sessionStatus: { name: "standardagent-absent/publish" } },
          },
          defineAgent({
            name: "missing_pkg_bindings",
            sideA: {
              prompt: "finisher",
              sessionStop: { name: "standardagent-absent/approve", messageProperty: "summary" },
              sessionFail: { name: "standardagent-absent/reject", messageProperty: "reason" },
              sessionStatus: { name: "standardagent-absent/publish", messageProperty: "status" },
            },
            sideB: { human: true },
          }),
        ],
        packages: [
          {
            packageId: "standardagent-installed",
            entryAgents: ["packed_valid"],
            models: [dummyModel()],
            tools: {
              approve: defineTool({ description: "Packed approve", execute: async () => ok("ok") }),
              reject: defineTool({ description: "Packed reject", execute: async () => ok("ok") }),
              publish: defineTool({ description: "Packed status", execute: async () => ok("ok") }),
            },
            prompts: [
              definePrompt({
                name: "packed_finisher",
                toolDescription: "Packed finisher",
                model: "conversational",
                prompt: "Finish packed work.",
                tools: ["approve", "reject", "publish"],
              }),
            ],
            agents: [
              defineAgent({
                name: "packed_valid",
                exposeAsTool: true,
                toolDescription: "Packed agent with valid session bindings",
                sideA: {
                  prompt: "packed_finisher",
                  sessionStop: { name: "standardagent-installed/approve" },
                  sessionFail: { name: "standardagent-installed/reject" },
                  sessionStatus: { name: "standardagent-installed/publish" },
                },
                sideB: { human: true },
              }),
            ],
          },
        ],
      } as Project

      return Effect.gen(function* () {
        const { issues } = yield* validate
        const errors = errorsOf(issues)

        // Valid neighbors (local and installed package) produce zero errors
        expect(errors.filter((i) => i.file.includes("local_bindings"))).toEqual([])
        expect(errors.filter((i) => i.file.includes("standardagent-installed"))).toEqual([])

        expect(
          errors.filter((i) => i.file.includes("bad_backing") && i.path === "sideB.sessionStatus").map((i) => i.code),
        ).toEqual(["agent_side_option_invalid_for_backing"])

        // Missing package on sessionStop, sessionFail, and sessionStatus each produce an error
        const missingErrors = errors.filter((i) => i.file.includes("missing_pkg_bindings"))
        expect(missingErrors.some((i) => i.path.startsWith("sideA.sessionStop"))).toBe(true)
        expect(missingErrors.some((i) => i.path.startsWith("sideA.sessionFail"))).toBe(true)
        expect(missingErrors.some((i) => i.path.startsWith("sideA.sessionStatus"))).toBe(true)
      }).pipe(Effect.provide(registryOf(proj)))
    },
  )

  it.effect(
    "enforces matching human-side conversational surface and exposeAsTool for handoff agents in prompt.tools while accepting matching prompt and handler targets",
    () => {
      const validateProject = (proj: Project) =>
        validate.pipe(
          Effect.map(({ issues }) => errorsOf(issues)),
          Effect.provide(registryOf(proj)),
        )

      const baseHandlers = {
        relay_a: defineHandler({ description: "Handler A", execute: async () => {} }),
        relay_b: defineHandler({ description: "Handler B", execute: async () => {} }),
      }

      const leafPrompt = definePrompt({
        name: "leaf",
        toolDescription: "Leaf prompt",
        model: "conversational",
        prompt: "Leaf.",
      })

      const targetHumanBPrompt = defineAgent({
        name: "target_human_b_prompt",
        exposeAsTool: true,
        toolDescription: "Prompt target with human on B",
        sideA: { prompt: "leaf" },
        sideB: { human: true },
      })
      const targetHumanBHandler = defineAgent({
        name: "target_human_b_handler",
        exposeAsTool: true,
        toolDescription: "Handler target with human on B",
        sideA: { handler: "relay_a" },
        sideB: { human: true },
      })
      const targetHumanAPrompt = defineAgent({
        name: "target_human_a_prompt",
        exposeAsTool: true,
        toolDescription: "Prompt target with human on A",
        sideA: { human: true },
        sideB: { prompt: "leaf" },
      })
      const targetHumanAHandler = defineAgent({
        name: "target_human_a_handler",
        exposeAsTool: true,
        toolDescription: "Handler target with human on A",
        sideA: { human: true },
        sideB: { handler: "relay_b" },
      })
      const targetNoHuman = defineAgent({
        name: "target_no_human",
        exposeAsTool: true,
        toolDescription: "Two-prompt agent with no human side",
        sideA: { prompt: "leaf" },
        sideB: { prompt: "leaf" },
      })
      const targetUnexposed = defineAgent({
        name: "target_unexposed",
        exposeAsTool: false,
        sideA: { prompt: "leaf" },
        sideB: { human: true },
      })

      return Effect.gen(function* () {
        // 1. Valid neighbors: matching human-on-B and matching human-on-A (both prompt and handler targets)
        const validErrors = yield* validateProject({
          models: [dummyModel()],
          handlers: baseHandlers,
          prompts: [
            leafPrompt,
            definePrompt({
              name: "source_b_prompt",
              toolDescription: "Source with human on B",
              model: "conversational",
              prompt: "Route B.",
              tools: ["target_human_b_prompt", "target_human_b_handler"],
            }),
            definePrompt({
              name: "source_a_prompt",
              toolDescription: "Source with human on A",
              model: "conversational",
              prompt: "Route A.",
              tools: ["target_human_a_prompt", "target_human_a_handler"],
            }),
          ],
          agents: [
            targetHumanBPrompt,
            targetHumanBHandler,
            targetHumanAPrompt,
            targetHumanAHandler,
            defineAgent({ name: "source_human_b", sideA: { prompt: "source_b_prompt" }, sideB: { human: true } }),
            defineAgent({ name: "source_human_a", sideA: { human: true }, sideB: { prompt: "source_a_prompt" } }),
          ],
        } as Project)
        expect(validErrors).toEqual([])

        // 2. Invalid: target has no human side
        const noHumanTargetErrors = yield* validateProject({
          models: [dummyModel()],
          prompts: [
            leafPrompt,
            definePrompt({
              name: "p_bad",
              toolDescription: "Bad handoff",
              model: "conversational",
              prompt: "Bad.",
              tools: ["target_no_human"],
            }),
          ],
          agents: [
            targetNoHuman,
            defineAgent({ name: "source_human_b", sideA: { prompt: "p_bad" }, sideB: { human: true } }),
          ],
        } as Project)
        expect(noHumanTargetErrors.length).toBeGreaterThan(0)

        // 3. Invalid: source has human on B, target has human on A
        const oppositeBtoAErrors = yield* validateProject({
          models: [dummyModel()],
          prompts: [
            leafPrompt,
            definePrompt({
              name: "p_bad",
              toolDescription: "Bad handoff",
              model: "conversational",
              prompt: "Bad.",
              tools: ["target_human_a_prompt"],
            }),
          ],
          agents: [
            targetHumanAPrompt,
            defineAgent({ name: "source_human_b", sideA: { prompt: "p_bad" }, sideB: { human: true } }),
          ],
        } as Project)
        expect(oppositeBtoAErrors.length).toBeGreaterThan(0)

        // 4. Invalid: source has human on A, target has human on B
        const oppositeAtoBErrors = yield* validateProject({
          models: [dummyModel()],
          prompts: [
            leafPrompt,
            definePrompt({
              name: "p_bad",
              toolDescription: "Bad handoff",
              model: "conversational",
              prompt: "Bad.",
              tools: ["target_human_b_prompt"],
            }),
          ],
          agents: [
            targetHumanBPrompt,
            defineAgent({ name: "source_human_a", sideA: { human: true }, sideB: { prompt: "p_bad" } }),
          ],
        } as Project)
        expect(oppositeAtoBErrors.length).toBeGreaterThan(0)

        // 5. Invalid: source agent has no human side (prompt x prompt)
        const noHumanSourceErrors = yield* validateProject({
          models: [dummyModel()],
          prompts: [
            leafPrompt,
            definePrompt({
              name: "p_bad",
              toolDescription: "Bad handoff",
              model: "conversational",
              prompt: "Bad.",
              tools: ["target_human_b_prompt"],
            }),
          ],
          agents: [
            targetHumanBPrompt,
            defineAgent({ name: "dual_source", sideA: { prompt: "p_bad" }, sideB: { prompt: "leaf" } }),
          ],
        } as Project)
        expect(noHumanSourceErrors.length).toBeGreaterThan(0)

        // 6. Invalid: target agent does not set exposeAsTool: true (already enforced)
        const unexposedErrors = yield* validateProject({
          models: [dummyModel()],
          prompts: [
            leafPrompt,
            definePrompt({
              name: "p_bad",
              toolDescription: "Bad handoff",
              model: "conversational",
              prompt: "Bad.",
              tools: ["target_unexposed"],
            }),
          ],
          agents: [
            targetUnexposed,
            defineAgent({ name: "source_human_b", sideA: { prompt: "p_bad" }, sideB: { human: true } }),
          ],
        } as Project)
        expect(unexposedErrors.map((e) => e.code)).toContain("prompt_tool_agent_not_exposed")
      })
    },
  )
})
