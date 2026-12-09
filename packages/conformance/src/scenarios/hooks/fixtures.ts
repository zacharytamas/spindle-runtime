import type { Message } from "@standardagents/spec"
import { stubTool, toolResults } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"

export const noop = { noop: stubTool("Does nothing", "noop") }

export const toolRows = (messages: readonly Message[]) =>
  toolResults(messages).map((m) => [m.tool_call_id, m.tool_status, m.content])

export const hookIds = (hooks: Setup["hooks"]) => (hooks ?? []).map((hook) => hook.id)
