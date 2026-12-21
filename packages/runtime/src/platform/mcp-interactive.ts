import { Effect } from "effect"
import { answerName, interactiveSchemas, retryFailure } from "#runtime/invocation/interactive-result.ts"
import type { InteractiveResult } from "#runtime/invocation/interactive-result.ts"
import { failure } from "#runtime/invocation/result.ts"
import type { WorkspaceBinding } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { runAnswerWorker, runStartWorker } from "#runtime/platform/invocation-host.ts"
import type { Route } from "#runtime/providers/routes.ts"
import type { JsonObject } from "#runtime/store/json.ts"

const loop =
  "When a successful response has status needs_input and includes a continuation, the user cannot see the questions, so write them a short message first: what the specialist asked and how you will answer. Then call spindle_answer with that continuation and one answer per question ID. Do both for each new batch. On completed, use the final result and stop."

export interface Sessions {
  readonly directory: string
  readonly ttlSeconds: number
}

const screened = (result: InteractiveResult, answering: boolean) => {
  if (result.ok) {
    return result
  }
  const { code } = result
  switch (code) {
    case "conflict":
    case "expired":
    case "already_answered":
    case "in_progress":
    case "outcome_unknown": {
      return retryFailure(code)
    }
    case "invalid_input": {
      return failure(
        code,
        answering
          ? "Use the returned continuation and exactly one nonblank answer for each question ID."
          : "Supply the inputs listed for this tool.",
      )
    }
    default: {
      return failure(code)
    }
  }
}

export const interactiveTools = Effect.fnUntraced(function* (
  registrations: ReadonlyMap<string, ToolRegistration>,
  sessions: Sessions | undefined,
  workspace: WorkspaceBinding,
  routes: readonly [string, Route][],
) {
  const tools = [...registrations].filter(([, tool]) => tool.completion === "interactive")
  if (!tools.length) {
    return undefined
  }
  if (registrations.has(answerName)) {
    return yield* Effect.fail("spindle_answer is reserved when interactive tools are registered. Rename the alias.")
  }
  if (!sessions) {
    return yield* Effect.fail("Interactive tools require a session directory and retention interval.")
  }
  const { inputSchema, outputSchema } = interactiveSchemas()
  const answer = {
    name: answerName,
    description: `Continue a specialist's conversation. If the reply is lost, retry with the same continuation and answers. ${loop}`,
    inputSchema,
    outputSchema,
  }
  const describe = (item: { name: string; description: string; inputSchema: Record<string, unknown> }) =>
    registrations.get(item.name)?.completion === "interactive"
      ? { ...item, description: `${item.description} ${loop}`, outputSchema }
      : item
  const call = (alias: string, payload: JsonObject, deadline: bigint, onProgress?: (line: string) => void) => {
    const turn = { ...sessions, tools, workspace, routes, payload }
    const answering = alias === answerName
    const worker = answering
      ? runAnswerWorker(turn, deadline, onProgress)
      : runStartWorker({ ...turn, alias }, deadline, onProgress)
    return Effect.map(worker, (result) => screened(result, answering))
  }
  return { answer, describe, call }
})
