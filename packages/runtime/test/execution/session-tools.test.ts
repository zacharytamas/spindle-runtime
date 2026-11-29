import { describe, expect, it } from "@effect/vitest"
import {
  defineAgent,
  defineHandler,
  defineModel,
  definePrompt,
  defineTool,
  type PromptSide,
  type ThreadState,
} from "@standardagents/spec"
import { ConfigProvider, Effect, Layer, Logger } from "effect"
import { z } from "zod"
import type { Project } from "../../../conformance/src/RuntimeDriver.ts"
import { ScriptedProvider } from "../../../conformance/src/ScriptedProvider.ts"
import { holding, ok, project, type Setup, stubTool } from "../../../conformance/src/scenarios/harness.ts"
import { forceTool } from "../../../conformance/src/scenarios/sides/fixtures.ts"
import type { ExecutionEvent, RunOutcome } from "../../src/execution/step.ts"
import { type StepFacts, stopReason } from "../../src/execution/stop-rules.ts"
import { layer as supervisorLayer } from "../../src/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "../../src/execution/trigger.ts"
import { MessageStore } from "../../src/store/MessageStore.ts"
import { RunStore } from "../../src/store/RunStore.ts"
import { ThreadStore } from "../../src/store/ThreadStore.ts"
import { registryOf } from "../spindle-driver.ts"
import { inMemory } from "../store/contract-fixtures.ts"

type ExtendedSetup = Setup & {
  readonly handlers?: Readonly<Record<string, unknown>>
  readonly packages?: ReadonlyArray<{
    readonly packageId: string
    readonly entryAgents?: ReadonlyArray<string>
    readonly agents?: Project["agents"]
    readonly prompts?: Project["prompts"]
    readonly models?: Project["models"]
    readonly tools?: Project["tools"]
    readonly hooks?: Project["hooks"]
    readonly handlers?: Readonly<Record<string, unknown>>
  }>
}

const makeLayer = (
  setup: ExtendedSetup,
  options: {
    readonly instanceEnv?: Readonly<Record<string, string>>
    readonly logs?: Array<string>
  } = {},
) => {
  const { handlers, packages, ...rest } = setup
  const proj = project(rest)
  const full = {
    ...proj,
    ...(handlers ? { handlers } : {}),
    ...(packages ? { packages } : {}),
  } as Project
  return Layer.mergeAll(
    registryOf(full),
    Layer.provideMerge(supervisorLayer(), inMemory),
    ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.instanceEnv ?? {})),
    options.logs
      ? Logger.layer([Logger.make((entry) => options.logs?.push(Logger.formatSimple.log(entry)))])
      : Layer.empty,
  )
}

const storedMessages = (threadId: string) =>
  MessageStore.use((store) => store.getMessages(threadId, { order: "asc", includeSilent: true }))

// Observable lifecycle surface of a RunOutcome, excluding raw provider model/handler telemetry.
const outcomeSurface = (outcome: RunOutcome | undefined) => {
  if (!outcome) return {}
  const { modelCalls: _mc, handlerCalls: _hc, ...rest } = outcome
  return rest
}

const side = (extra: Partial<PromptSide> = {}): PromptSide => ({ prompt: "assistant", ...extra })

const step = (extra: Partial<StepFacts> = {}): StepFacts => ({
  text: null,
  calls: [],
  sideSteps: 1,
  totalSteps: 1,
  ...extra,
})

describe("Session tools (M2b-4)", () => {
  describe("stopReason unit precedence", () => {
    it("places sessionStop and sessionFail ahead of stopTool, stopOnResponse, maxSteps, and stepCap, while sessionStatus never stops", () => {
      expect(
        stopReason(
          step({ text: "done", calls: [{ name: "finish" }, { name: "approve" }], sideSteps: 1, totalSteps: 1 }),
          side({ sessionStop: { name: "approve" }, stopTool: "finish", maxSteps: 1 }),
          1,
        ),
      ).toBe("session_stop")

      expect(
        stopReason(
          step({ text: "done", calls: [{ name: "finish" }, { name: "reject" }], sideSteps: 1, totalSteps: 1 }),
          side({ sessionFail: { name: "reject" }, stopTool: "finish", maxSteps: 1 }),
          1,
        ),
      ).toBe("session_fail")

      expect(
        stopReason(
          step({ calls: [{ name: "publish_status" }], sideSteps: 1, totalSteps: 1 }),
          side({ sessionStatus: { name: "publish_status" }, maxSteps: 5 }),
          100,
        ),
      ).toBeUndefined()
    })
  })

  it.effect(
    "evaluates sessionStop and sessionFail ahead of forceTurn, stopTool, maxSteps, maxSessionTurns, and stepCap, and yields to cooperative stop()",
    () => {
      const stopProviderA = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c1", name: "force_b", arguments: {} },
            { id: "c2", name: "finish", arguments: {} },
            { id: "c3", name: "approve", arguments: { summary: "approved" } },
          ],
        },
      ])
      const failProviderA = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c1", name: "force_b", arguments: {} },
            { id: "c2", name: "finish", arguments: {} },
            { id: "c3", name: "reject", arguments: { reason: "rejected" } },
          ],
        },
      ])
      const coopStopProviderA = new ScriptedProvider([
        { text: "First turn of the session." },
        {
          toolCalls: [
            { id: "c1", name: "coop_stop", arguments: {} },
            { id: "c2", name: "approve", arguments: { summary: "must yield to stop()" } },
          ],
        },
        { text: "Second turn of the same session." },
      ])
      const providerB = new ScriptedProvider([{ text: "B must never run" }])

      const live = makeLayer({
        provider: stopProviderA,
        models: [
          defineModel({ name: "fail_model", provider: failProviderA.factory, model: "fail-v1" }),
          defineModel({ name: "coop_model", provider: coopStopProviderA.factory, model: "coop-v1" }),
          defineModel({ name: "model_b", provider: providerB.factory, model: "b-v1" }),
        ],
        tools: {
          force_b: forceTool("b"),
          finish: stubTool("Side stop tool", "finished"),
          approve: defineTool({
            description: "End session successfully",
            args: z.object({ summary: z.string() }),
            execute: async () => ok("approved-tool"),
          }),
          reject: defineTool({
            description: "End session with failure",
            args: z.object({ reason: z.string() }),
            execute: async () => ok("rejected-tool"),
          }),
          coop_stop: defineTool({
            description: "Requests cooperative execution stop",
            execute: async (state: ThreadState) => {
              state.execution?.stop()
              return ok("stopping")
            },
          }),
        },
        prompt: {
          name: "prompt_stop",
          tools: ["force_b", "finish", "approve"],
        },
        prompts: [
          definePrompt({
            name: "prompt_fail",
            toolDescription: "Fail prompt",
            model: "fail_model",
            prompt: "Fail.",
            tools: ["force_b", "finish", "reject"],
          }),
          definePrompt({
            name: "prompt_coop",
            toolDescription: "Coop stop prompt",
            model: "coop_model",
            prompt: "Coop stop.",
            tools: ["coop_stop", "approve"],
          }),
          definePrompt({
            name: "prompt_b",
            toolDescription: "Side B prompt",
            model: "model_b",
            prompt: "Side B.",
          }),
        ],
        agent: {
          name: "pair_stop",
          maxSessionTurns: 1,
          sideA: {
            prompt: "prompt_stop",
            stopTool: "finish",
            maxSteps: 1,
            sessionStop: { name: "approve", messageProperty: "summary" },
          },
          sideB: { prompt: "prompt_b" },
        },
        agents: [
          defineAgent({
            name: "pair_fail",
            maxSessionTurns: 1,
            sideA: {
              prompt: "prompt_fail",
              stopTool: "finish",
              maxSteps: 1,
              sessionFail: { name: "reject", messageProperty: "reason" },
            },
            sideB: { prompt: "prompt_b" },
          }),
          defineAgent({
            name: "pair_coop",
            maxSessionTurns: 2,
            sideA: {
              prompt: "prompt_coop",
              sessionStop: { name: "approve", messageProperty: "summary" },
            },
            sideB: { human: true },
          }),
        ],
      })

      return Effect.gen(function* () {
        const tStop = yield* createThread("pair_stop")
        const rStop = yield* sendMessage(tStop.id, "go", { stepCap: 1 })
        expect(rStop.outcome).toMatchObject({ status: "idle", reason: "session_stop", steps: 1 })
        const stopStatus = yield* Effect.flatMap(stateAtRest(tStop.id), (s) => Effect.promise(() => s.status()))
        expect(stopStatus).toMatchObject({ state: "idle", reason: "session_stop" })

        const tFail = yield* createThread("pair_fail")
        const rFail = yield* sendMessage(tFail.id, "go", { stepCap: 1 })
        expect(rFail.outcome).toMatchObject({ status: "failed", reason: "session_fail", steps: 1 })
        const failStatus = yield* Effect.flatMap(stateAtRest(tFail.id), (s) => Effect.promise(() => s.status()))
        expect(failStatus).toMatchObject({ state: "failed", reason: "session_fail" })

        const tCoop = yield* createThread("pair_coop")
        const rCoop1 = yield* sendMessage(tCoop.id, "first")
        expect(rCoop1.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        const rCoop2 = yield* sendMessage(tCoop.id, "go", { stepCap: 1 })
        expect(rCoop2.outcome).toMatchObject({ status: "idle", reason: "aborted", steps: 1 })
        const rCoop3 = yield* sendMessage(tCoop.id, "again")
        expect(rCoop3.outcome).toMatchObject({ status: "idle", reason: "max_session_turns" })

        expect(providerB.requests).toHaveLength(0)
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "extracts and redacts messageProperty for sessionStop, sessionFail, and sessionStatus, and matches both local and qualified packed tool names",
    () => {
      const secretStop = "STOP_SECRET_ALPHA_11"
      const secretFail = "FAIL_SECRET_BETA_22"
      const secretStatus = "STATUS_SECRET_GAMMA_33"
      const logs: Array<string> = []

      const localStopProvider = new ScriptedProvider([
        {
          toolCalls: [
            {
              id: "c_stop",
              name: "approve",
              arguments: { summary: `approved-summary ${secretStop}`, extra: "unrelated-stop-extra" },
            },
          ],
        },
      ])
      const localFailProvider = new ScriptedProvider([
        {
          toolCalls: [
            {
              id: "c_fail",
              name: "reject",
              arguments: { reason: `failure-reason ${secretFail}`, extra: "unrelated-fail-extra" },
            },
          ],
        },
      ])
      const localStatusProvider = new ScriptedProvider([
        {
          toolCalls: [
            {
              id: "c_status",
              name: "publish_status",
              arguments: { status: `phase-sync ${secretStatus}`, extra: "unrelated-status-extra" },
            },
          ],
        },
        { text: "Continued after sessionStatus and finished cleanly." },
      ])
      const packedSessionProvider = new ScriptedProvider([
        {
          toolCalls: [
            {
              id: "c_p_status",
              name: "report_status",
              arguments: { status: `packed-status ${secretStatus}` },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "c_p_stop",
              name: "close_ok",
              arguments: { summary: `packed-stop ${secretStop}` },
            },
          ],
        },
      ])
      const packedFailProvider = new ScriptedProvider([
        {
          toolCalls: [
            {
              id: "c_p_fail",
              name: "close_err",
              arguments: { reason: `packed-fail ${secretFail}` },
            },
          ],
        },
      ])

      const live = makeLayer(
        {
          provider: localStopProvider,
          models: [
            defineModel({ name: "fail_model", provider: localFailProvider.factory, model: "fail-v1" }),
            defineModel({ name: "status_model", provider: localStatusProvider.factory, model: "status-v1" }),
            defineModel({ name: "packed_stop_model", provider: packedSessionProvider.factory, model: "pstop-v1" }),
            defineModel({ name: "packed_fail_model", provider: packedFailProvider.factory, model: "pfail-v1" }),
          ],
          tools: {
            approve: defineTool({
              description: "Approve session",
              args: z.object({ summary: z.string(), extra: z.string().optional() }),
              execute: async () => ok("tool-return-stop"),
            }),
            reject: defineTool({
              description: "Fail session",
              args: z.object({ reason: z.string(), extra: z.string().optional() }),
              execute: async () => ok("tool-return-fail"),
            }),
            publish_status: defineTool({
              description: "Publish progress",
              args: z.object({ status: z.string(), extra: z.string().optional() }),
              execute: async () => ok("tool-return-status"),
            }),
          },
          prompt: {
            name: "p_stop",
            tools: ["approve"],
          },
          prompts: [
            definePrompt({
              name: "p_fail",
              toolDescription: "Fail prompt",
              model: "fail_model",
              prompt: "Fail.",
              tools: ["reject"],
            }),
            definePrompt({
              name: "p_status",
              toolDescription: "Status prompt",
              model: "status_model",
              prompt: "Status.",
              tools: ["publish_status"],
            }),
          ],
          agent: {
            name: "local_stop",
            sideA: {
              prompt: "p_stop",
              sessionStop: { name: "approve", messageProperty: "summary" },
            },
            sideB: { human: true },
          },
          agents: [
            defineAgent({
              name: "local_fail",
              sideA: {
                prompt: "p_fail",
                sessionFail: { name: "reject", messageProperty: "reason" },
              },
              sideB: { human: true },
            }),
            defineAgent({
              name: "local_status",
              sideA: {
                prompt: "p_status",
                sessionStatus: { name: "publish_status", messageProperty: "status" },
              },
              sideB: { human: true },
            }),
          ],
          packages: [
            {
              packageId: "standardagent-session",
              entryAgents: ["packed_stop", "packed_fail"],
              models: [
                defineModel({ name: "pstop_m", provider: packedSessionProvider.factory, model: "pstop-v1" }),
                defineModel({ name: "pfail_m", provider: packedFailProvider.factory, model: "pfail-v1" }),
              ],
              tools: {
                close_ok: defineTool({
                  description: "Packed stop",
                  args: z.object({ summary: z.string() }),
                  execute: async () => ok("packed-ok"),
                }),
                close_err: defineTool({
                  description: "Packed fail",
                  args: z.object({ reason: z.string() }),
                  execute: async () => ok("packed-err"),
                }),
                report_status: defineTool({
                  description: "Packed status",
                  args: z.object({ status: z.string() }),
                  execute: async () => ok("packed-status-ack"),
                }),
              },
              prompts: [
                definePrompt({
                  name: "packed_stop_prompt",
                  toolDescription: "Packed stop prompt",
                  model: "pstop_m",
                  prompt: "Packed stop.",
                  tools: ["report_status", "close_ok"],
                }),
                definePrompt({
                  name: "packed_fail_prompt",
                  toolDescription: "Packed fail prompt",
                  model: "pfail_m",
                  prompt: "Packed fail.",
                  tools: ["close_err"],
                }),
              ],
              agents: [
                defineAgent({
                  name: "packed_stop",
                  exposeAsTool: true,
                  toolDescription: "Packed session stop agent",
                  sideA: {
                    prompt: "packed_stop_prompt",
                    sessionStatus: { name: "standardagent-session/report_status", messageProperty: "status" },
                    sessionStop: { name: "standardagent-session/close_ok", messageProperty: "summary" },
                  },
                  sideB: { human: true },
                }),
                defineAgent({
                  name: "packed_fail",
                  exposeAsTool: true,
                  toolDescription: "Packed session fail agent",
                  sideA: {
                    prompt: "packed_fail_prompt",
                    sessionFail: { name: "standardagent-session/close_err", messageProperty: "reason" },
                  },
                  sideB: { human: true },
                }),
              ],
            },
          ],
        },
        { logs },
      )

      return Effect.gen(function* () {
        // 1. Local sessionStop with secret redaction
        const stopThread = yield* createThread("local_stop")
        const stopRest = yield* stateAtRest(stopThread.id)
        yield* Effect.promise(() => stopRest.setEnv("S_STOP", secretStop))
        const stopRes = yield* sendMessage(stopThread.id, "stop now")
        expect(stopRes.outcome).toMatchObject({ status: "idle", reason: "session_stop", steps: 1 })
        const stopSurface = outcomeSurface(stopRes.outcome)
        expect(holding(stopSurface, "approved-summary [redacted]").length).toBeGreaterThan(0)
        expect(holding(stopSurface, "unrelated-stop-extra")).toEqual([])
        expect(holding(stopRes.outcome, secretStop)).toEqual([])
        expect(holding(logs, secretStop)).toEqual([])

        // 2. Local sessionFail with secret redaction
        const failThread = yield* createThread("local_fail")
        const failRest = yield* stateAtRest(failThread.id)
        yield* Effect.promise(() => failRest.setEnv("S_FAIL", secretFail))
        const failRes = yield* sendMessage(failThread.id, "fail now")
        expect(failRes.outcome).toMatchObject({ status: "failed", reason: "session_fail", steps: 1 })
        const failSurface = outcomeSurface(failRes.outcome)
        expect(holding(failSurface, "failure-reason [redacted]").length).toBeGreaterThan(0)
        expect(holding(failSurface, "unrelated-fail-extra")).toEqual([])
        expect(holding(failRes.outcome, secretFail)).toEqual([])
        expect(holding(logs, secretFail)).toEqual([])

        // 3. Local sessionStatus updates without ending turn/session, redacting secrets
        const statusThread = yield* createThread("local_status")
        const statusRest = yield* stateAtRest(statusThread.id)
        yield* Effect.promise(() => statusRest.setEnv("S_STATUS", secretStatus))
        const observed: Array<ExecutionEvent> = []
        const statusRes = yield* sendMessage(statusThread.id, "report progress", {
          observe: (event) => Effect.sync(() => void observed.push(event)),
        })
        expect(statusRes.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 2 })
        expect(localStatusProvider.requests).toHaveLength(2)
        const nonCallMessages = (yield* storedMessages(statusThread.id)).messages.filter((m) => m.tool_calls === null)
        const statusSurface = {
          outcome: outcomeSurface(statusRes.outcome),
          observed: observed.filter(
            (e) => e.type !== "request" && (e.type !== "message" || e.message.tool_calls === null),
          ),
          nonCallMessages,
        }
        expect(holding(statusSurface, "phase-sync [redacted]").length).toBeGreaterThan(0)
        expect(holding(statusSurface, "unrelated-status-extra")).toEqual([])
        expect(holding({ statusSurface, observed, requests: localStatusProvider.requests }, secretStatus)).toEqual([])
        const replay = localStatusProvider.requests[1]?.messages.flatMap((message) =>
          "toolCalls" in message ? (message.toolCalls ?? []) : [],
        )
        expect(replay?.[0]?.arguments).toEqual({ status: "phase-sync [redacted]", extra: "unrelated-status-extra" })
        expect(holding(logs, secretStatus)).toEqual([])

        // 4. Qualified packed tool names match offered short names for sessionStatus, sessionStop, and sessionFail
        const pStopThread = yield* createThread("standardagent-session/packed_stop")
        const pStopRest = yield* stateAtRest(pStopThread.id)
        yield* Effect.promise(() => pStopRest.setEnv("S_STOP", secretStop))
        yield* Effect.promise(() => pStopRest.setEnv("S_STATUS", secretStatus))
        const pStopRes = yield* sendMessage(pStopThread.id, "run packed stop")
        expect(pStopRes.outcome).toMatchObject({ status: "idle", reason: "session_stop", steps: 2 })
        expect(holding(outcomeSurface(pStopRes.outcome), "packed-stop [redacted]").length).toBeGreaterThan(0)
        expect(holding(pStopRes.outcome, secretStop)).toEqual([])
        expect(holding(pStopRes.outcome, secretStatus)).toEqual([])

        const pFailThread = yield* createThread("standardagent-session/packed_fail")
        const pFailRest = yield* stateAtRest(pFailThread.id)
        yield* Effect.promise(() => pFailRest.setEnv("S_FAIL", secretFail))
        const pFailRes = yield* sendMessage(pFailThread.id, "run packed fail")
        expect(pFailRes.outcome).toMatchObject({ status: "failed", reason: "session_fail", steps: 1 })
        expect(holding(outcomeSurface(pFailRes.outcome), "packed-fail [redacted]").length).toBeGreaterThan(0)
        expect(holding(pFailRes.outcome, secretFail)).toEqual([])
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "distinguishes single-side turn completion from two-sided session termination across prompt x prompt and prompt x handler, enforces side-scoped bindings, resets session_turns, keeps queued work pending, and never terminates the thread",
    () => {
      // Case 1: Worker (Side A) x Reviewer (Side B) with maxSessionTurns: 4
      // Session 1:
      //   Turn 1 (A): text "draft v1" (stop_on_response -> ends A's turn only, session_turns = 1)
      //   Turn 2 (B): sessionStatus("reviewing v1") -> continues -> stopTool("request_changes") (ends B's turn only, session_turns = 2)
      //   Turn 3 (A): text "draft v2" (stop_on_response -> ends A's turn only, session_turns = 3)
      //   Turn 4 (B): queues follow-up user message + calls sessionStop("approved v2") -> beats maxSessionTurns: 4!
      // Session 2 (proves session_turns reset to 0 and history intact):
      //   Takes 4 full turns (A -> B -> A -> B) before max_session_turns fires!
      const workerProvider = new ScriptedProvider([
        { text: "draft v1" },
        { text: "draft v2" },
        // Session 2:
        { text: "session2 draft 1" },
        { text: "session2 draft 2" },
      ])
      const reviewerProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_st", name: "update_status", arguments: { status: "reviewing v1" } }] },
        { toolCalls: [{ id: "c_rc", name: "request_changes", arguments: {} }] },
        {
          toolCalls: [
            { id: "c_q", name: "queue_next_session", arguments: {} },
            { id: "c_ok", name: "approve_asset", arguments: { summary: "approved v2" } },
          ],
        },
        // Session 2:
        { toolCalls: [{ id: "c_s2_b1", name: "request_changes", arguments: {} }] },
        { toolCalls: [{ id: "c_s2_b2", name: "request_changes", arguments: {} }] },
      ])

      // Case 2: prompt x prompt where Side A fails the session via sessionFail on Turn 1
      const failWorkerProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c_fq", name: "queue_next_session", arguments: {} },
            { id: "c_ff", name: "fail_asset", arguments: { reason: "corrupt sprite" } },
          ],
        },
        { text: "Session 2 recovered after sessionFail." },
      ])
      const failReviewerProvider = new ScriptedProvider([{ text: "Reviewer runs only in session 2." }])

      // Case 3: prompt x handler where Side A prompt calls sessionStop -> handler Side B must NOT run
      let handlerInvoked = false
      const promptVsHandlerProvider = new ScriptedProvider([
        { text: "closing", toolCalls: [{ id: "c_ph_stop", name: "approve_asset", arguments: { summary: "done" } }] },
      ])

      // Case 4: Side-scoped binding isolation (Side A binds sessionStop: approve_asset; Side B offers approve_asset unbound)
      const scopedProviderA = new ScriptedProvider([
        { text: "A hands off to B" },
        { toolCalls: [{ id: "c_a_stops", name: "approve_asset", arguments: { summary: "A stops session" } }] },
      ])
      const scopedProviderB = new ScriptedProvider([
        { toolCalls: [{ id: "c_b_unbound", name: "approve_asset", arguments: { summary: "B does not bind it" } }] },
        { text: "B hands back to A" },
      ])

      const live = makeLayer({
        provider: workerProvider,
        models: [
          defineModel({ name: "reviewer_model", provider: reviewerProvider.factory, model: "rev-v1" }),
          defineModel({ name: "fail_w_model", provider: failWorkerProvider.factory, model: "fw-v1" }),
          defineModel({ name: "fail_r_model", provider: failReviewerProvider.factory, model: "fr-v1" }),
          defineModel({ name: "ph_model", provider: promptVsHandlerProvider.factory, model: "ph-v1" }),
          defineModel({ name: "scoped_a_model", provider: scopedProviderA.factory, model: "sa-v1" }),
          defineModel({ name: "scoped_b_model", provider: scopedProviderB.factory, model: "sb-v1" }),
        ],
        handlers: {
          peer_handler: defineHandler({
            description: "Handler on side B that must not run after side A sessionStop",
            execute: async () => {
              handlerInvoked = true
            },
          }),
        },
        tools: {
          update_status: defineTool({
            description: "Updates progress status",
            args: z.object({ status: z.string() }),
            execute: async () => ok("status updated"),
          }),
          request_changes: stubTool("Ends reviewer turn only", "changes requested"),
          approve_asset: defineTool({
            description: "Approves asset and ends session",
            args: z.object({ summary: z.string() }),
            execute: async () => ok("asset approved"),
          }),
          fail_asset: defineTool({
            description: "Fails asset and ends session",
            args: z.object({ reason: z.string() }),
            execute: async () => ok("asset failed"),
          }),
          queue_next_session: defineTool({
            description: "Queues a message for the next session",
            execute: async (state: ThreadState) => {
              await state.queueMessage({ role: "user", content: "queued-for-later-session" })
              return ok("queued")
            },
          }),
        },
        prompt: {
          name: "worker",
          includeChat: true,
          tools: ["fail_asset", "queue_next_session"],
        },
        prompts: [
          definePrompt({
            name: "reviewer",
            toolDescription: "Reviewer prompt",
            model: "reviewer_model",
            prompt: "Review drafts.",
            includeChat: true,
            tools: ["update_status", "request_changes", "approve_asset", "queue_next_session"],
          }),
          definePrompt({
            name: "fail_worker",
            toolDescription: "Fail worker",
            model: "fail_w_model",
            prompt: "Worker.",
            includeChat: true,
            tools: ["fail_asset", "queue_next_session"],
          }),
          definePrompt({
            name: "fail_reviewer",
            toolDescription: "Fail reviewer",
            model: "fail_r_model",
            prompt: "Reviewer.",
            includeChat: true,
          }),
          definePrompt({
            name: "ph_prompt",
            toolDescription: "Prompt opposite handler",
            model: "ph_model",
            prompt: "Stop session before handler runs.",
            tools: ["approve_asset"],
          }),
          definePrompt({
            name: "scoped_a",
            toolDescription: "Side A with sessionStop",
            model: "scoped_a_model",
            prompt: "Side A.",
            tools: ["approve_asset"],
          }),
          definePrompt({
            name: "scoped_b",
            toolDescription: "Side B with unbound approve_asset",
            model: "scoped_b_model",
            prompt: "Side B.",
            tools: ["approve_asset"],
          }),
        ],
        agent: {
          name: "asset_pair",
          maxSessionTurns: 4,
          sideA: {
            prompt: "worker",
            stopOnResponse: true,
            sessionFail: { name: "fail_asset", messageProperty: "reason" },
          },
          sideB: {
            prompt: "reviewer",
            stopOnResponse: false,
            stopTool: "request_changes",
            sessionStop: { name: "approve_asset", messageProperty: "summary" },
            sessionStatus: { name: "update_status", messageProperty: "status" },
          },
        },
        agents: [
          defineAgent({
            name: "fail_pair",
            maxSessionTurns: 2,
            sideA: {
              prompt: "fail_worker",
              sessionFail: { name: "fail_asset", messageProperty: "reason" },
            },
            sideB: { prompt: "fail_reviewer" },
          }),
          defineAgent({
            name: "prompt_handler_pair",
            sideA: {
              prompt: "ph_prompt",
              sessionStop: { name: "approve_asset", messageProperty: "summary" },
            },
            sideB: { handler: "peer_handler" },
          }),
          defineAgent({
            name: "scoped_pair",
            maxSessionTurns: 6,
            sideA: {
              prompt: "scoped_a",
              sessionStop: { name: "approve_asset", messageProperty: "summary" },
            },
            sideB: {
              prompt: "scoped_b",
            },
          }),
        ],
      })

      return Effect.gen(function* () {
        // Case 1: Worker x Reviewer two-sided session
        const pairThread = yield* createThread("asset_pair")
        const s1 = yield* sendMessage(pairThread.id, "Create game sprite")
        expect(s1.outcome).toMatchObject({ status: "idle", reason: "session_stop" })
        expect(workerProvider.requests).toHaveLength(2)
        expect(reviewerProvider.requests).toHaveLength(3)
        const afterS1 = yield* ThreadStore.use((s) => s.getThread(pairThread.id))
        expect(afterS1.terminated).toBeNull()
        // Queued message stayed pending (continueIfQueued: false)
        expect(yield* RunStore.use((s) => s.queueLength(pairThread.id))).toBe(1)

        // Session 2: session_turns was reset to 0 so all 4 turns run before max_session_turns!
        const s2 = yield* sendMessage(pairThread.id, "Create second sprite")
        expect(s2.outcome).toMatchObject({ status: "idle", reason: "max_session_turns" })
        expect(workerProvider.requests).toHaveLength(4)
        expect(reviewerProvider.requests).toHaveLength(5)
        const pairMsgs = (yield* storedMessages(pairThread.id)).messages
        expect(pairMsgs.some((m) => m.content === "Create game sprite")).toBe(true)
        expect(pairMsgs.some((m) => m.content === "queued-for-later-session")).toBe(true)
        expect(pairMsgs.some((m) => m.content === "Create second sprite")).toBe(true)

        // Case 2: sessionFail on Side A stops two-sided session without invoking Side B, keeps thread open
        const failThread = yield* createThread("fail_pair")
        const f1 = yield* sendMessage(failThread.id, "Build broken asset")
        expect(f1.outcome).toMatchObject({ status: "failed", reason: "session_fail", steps: 1 })
        expect(failReviewerProvider.requests).toHaveLength(0)
        expect((yield* ThreadStore.use((s) => s.getThread(failThread.id))).terminated).toBeNull()
        expect(yield* RunStore.use((s) => s.queueLength(failThread.id))).toBe(1)

        const f2 = yield* sendMessage(failThread.id, "Retry asset")
        expect(f2.outcome).toMatchObject({ status: "idle", reason: "max_session_turns" })
        expect(failReviewerProvider.requests).toHaveLength(1)

        // Case 3: prompt x handler sessionStop prevents delivering to opposite handler side
        const phThread = yield* createThread("prompt_handler_pair")
        const phRes = yield* sendMessage(phThread.id, "Go")
        expect(phRes.outcome).toMatchObject({ status: "idle", reason: "session_stop", steps: 1 })
        expect(handlerInvoked).toBe(false)
        expect((yield* ThreadStore.use((s) => s.getThread(phThread.id))).terminated).toBeNull()

        // Case 4: Side-scoped binding — calling approve_asset on unbound Side B does NOT end session
        const scopedThread = yield* createThread("scoped_pair")
        const scopedRes = yield* sendMessage(scopedThread.id, "Check side scoping")
        expect(scopedRes.outcome).toMatchObject({ status: "idle", reason: "session_stop" })
        expect(scopedProviderB.requests).toHaveLength(2)
        expect(scopedProviderA.requests).toHaveLength(2)
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "shares state.stopSession() session-end semantics on prompt x human (resets session_turns, keeps queued work pending, leaves thread open, unlike stopTool)",
    () => {
      const stopToolProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c_q1", name: "queue_followup", arguments: {} },
            { id: "c_st1", name: "finish", arguments: {} },
          ],
        },
        { text: "Drained queued message on turn 2 and hit maxSessionTurns" },
      ])
      const sessionStopProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c_q2", name: "queue_followup", arguments: {} },
            { id: "c_ss", name: "approve", arguments: { summary: "session done" } },
          ],
        },
        // Next session must have a full 2-turn budget (session_turns reset to 0)
        { text: "New session turn 1" },
        { text: "New session turn 2 hits max_session_turns" },
      ])
      const sessionFailProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c_q3", name: "queue_followup", arguments: {} },
            { id: "c_sf", name: "reject", arguments: { reason: "session failed" } },
          ],
        },
        { text: "Recovered turn 1" },
        { text: "Recovered turn 2 hits max_session_turns" },
      ])

      const live = makeLayer({
        provider: stopToolProvider,
        models: [
          defineModel({ name: "ss_model", provider: sessionStopProvider.factory, model: "ss-v1" }),
          defineModel({ name: "sf_model", provider: sessionFailProvider.factory, model: "sf-v1" }),
        ],
        tools: {
          queue_followup: defineTool({
            description: "Queues a follow-up user message",
            execute: async (state: ThreadState) => {
              await state.queueMessage({ role: "user", content: "queued-followup" })
              return ok("queued")
            },
          }),
          finish: stubTool("Turn stop tool", "turn done"),
          approve: defineTool({
            description: "Session stop tool",
            args: z.object({ summary: z.string() }),
            execute: async () => ok("approved"),
          }),
          reject: defineTool({
            description: "Session fail tool",
            args: z.object({ reason: z.string() }),
            execute: async () => ok("rejected"),
          }),
        },
        prompt: {
          name: "p_turn_stop",
          tools: ["queue_followup", "finish"],
        },
        prompts: [
          definePrompt({
            name: "p_session_stop",
            toolDescription: "Session stop prompt",
            model: "ss_model",
            prompt: "Stop session.",
            tools: ["queue_followup", "approve"],
          }),
          definePrompt({
            name: "p_session_fail",
            toolDescription: "Session fail prompt",
            model: "sf_model",
            prompt: "Fail session.",
            tools: ["queue_followup", "reject"],
          }),
        ],
        agent: {
          name: "human_stop_tool",
          maxSessionTurns: 2,
          sideA: { prompt: "p_turn_stop", stopTool: "finish" },
          sideB: { human: true },
        },
        agents: [
          defineAgent({
            name: "human_session_stop",
            maxSessionTurns: 2,
            sideA: {
              prompt: "p_session_stop",
              sessionStop: { name: "approve", messageProperty: "summary" },
            },
            sideB: { human: true },
          }),
          defineAgent({
            name: "human_session_fail",
            maxSessionTurns: 2,
            sideA: {
              prompt: "p_session_fail",
              sessionFail: { name: "reject", messageProperty: "reason" },
            },
            sideB: { human: true },
          }),
        ],
      })

      return Effect.gen(function* () {
        // Control: stopTool continues to drain queued work in the same execution and increments session_turns
        const tCtrl = yield* createThread("human_stop_tool")
        const dCtrl = yield* sendMessage(tCtrl.id, "go")
        expect(dCtrl.outcome).toMatchObject({ status: "idle", reason: "max_session_turns", steps: 2 })
        expect(yield* RunStore.use((s) => s.queueLength(tCtrl.id))).toBe(0)

        // sessionStop: ends session immediately, leaves queued message pending, resets session_turns to 0, keeps thread open
        const tStop = yield* createThread("human_session_stop")
        const dStop1 = yield* sendMessage(tStop.id, "go")
        expect(dStop1.outcome).toMatchObject({ status: "idle", reason: "session_stop", steps: 1 })
        expect((yield* ThreadStore.use((s) => s.getThread(tStop.id))).terminated).toBeNull()
        expect(yield* RunStore.use((s) => s.queueLength(tStop.id))).toBe(1)

        // Fresh session takes 2 turns (turn 1 drains queued-followup + "next1", turn 2 takes "next2" -> max_session_turns)
        const dStop2 = yield* sendMessage(tStop.id, "next1")
        expect(dStop2.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        const dStop3 = yield* sendMessage(tStop.id, "next2")
        expect(dStop3.outcome).toMatchObject({ status: "idle", reason: "max_session_turns" })

        // sessionFail: ends session with failed/session_fail, leaves queued message pending, resets session_turns to 0, keeps thread open
        const tFail = yield* createThread("human_session_fail")
        const dFail1 = yield* sendMessage(tFail.id, "go")
        expect(dFail1.outcome).toMatchObject({ status: "failed", reason: "session_fail", steps: 1 })
        expect((yield* ThreadStore.use((s) => s.getThread(tFail.id))).terminated).toBeNull()
        expect(yield* RunStore.use((s) => s.queueLength(tFail.id))).toBe(1)

        const dFail2 = yield* sendMessage(tFail.id, "after-fail-1")
        expect(dFail2.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        const dFail3 = yield* sendMessage(tFail.id, "after-fail-2")
        expect(dFail3.outcome).toMatchObject({ status: "idle", reason: "max_session_turns" })
      }).pipe(Effect.provide(live))
    },
  )
})
