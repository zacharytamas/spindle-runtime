import type { PromptSide } from "@standardagents/spec"
import { someIndex } from "#runtime/untrusted.ts"

export interface StepFacts {
  readonly text: string | null
  readonly calls: ReadonlyArray<{ readonly name: string; readonly problem?: string | undefined }>
  readonly sideSteps: number
  readonly totalSteps: number
}

interface StopRule {
  readonly reason:
    | "session_stop"
    | "session_fail"
    | "stop_tool"
    | "stop_on_response"
    | "max_side_steps"
    | "max_total_steps"
  readonly applies: (step: StepFacts, side: PromptSide, stepCap: number) => boolean
}

// Runtime section 6 and Agents section 4 order the rules.
const STOP_RULES: ReadonlyArray<StopRule> = [
  {
    reason: "session_stop",
    applies: (step, side) =>
      someIndex(step.calls, (call) => call.problem === undefined && call.name === side.sessionStop?.name),
  },
  {
    reason: "session_fail",
    applies: (step, side) =>
      someIndex(step.calls, (call) => call.problem === undefined && call.name === side.sessionFail?.name),
  },
  {
    reason: "stop_tool",
    applies: (step, side) =>
      side.stopTool !== undefined && someIndex(step.calls, (call) => call.name === side.stopTool),
  },
  {
    reason: "stop_on_response",
    applies: (step, side) =>
      side.stopOnResponse !== false && step.calls.length === 0 && (step.text ?? "").trim() !== "",
  },
  {
    reason: "max_side_steps",
    applies: (step, side) => side.maxSteps !== undefined && step.sideSteps >= side.maxSteps,
  },
  {
    reason: "max_total_steps",
    applies: (step, _side, stepCap) => step.totalSteps >= stepCap,
  },
]

export const stopReason = (step: StepFacts, side: PromptSide, stepCap: number) =>
  STOP_RULES.find((rule) => rule.applies(step, side, stepCap))?.reason

export const atRuntimeCap = (reason: string) =>
  reason === "max_session_turns" || reason === "max_total_steps" || reason === "max_total_turns"
