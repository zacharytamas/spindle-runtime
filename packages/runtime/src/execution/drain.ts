import type { AttachmentRef, Message } from "@standardagents/spec"
import { Effect } from "effect"
import { learnDefaults } from "#runtime/execution/env.ts"
import { commitMessage } from "#runtime/execution/messages.ts"
import { nextDelivery } from "#runtime/execution/next-delivery.ts"
import { mapStrings } from "#runtime/execution/redact.ts"
import type { SideScope, ThreadScope, ToolScope } from "#runtime/execution/step.ts"
import { callStarted, completeCall, hookCall } from "#runtime/execution/tool-lifecycle.ts"
import { executeTool, learnToolVariables, scopeFor, toolFailure } from "#runtime/execution/tools.ts"
import type { ToolCall } from "#runtime/execution/tools.ts"
import {
  isAgentTool,
  isFunctionTool,
  isLifecycleName,
  isPromptTool,
  otherSide,
  roleOf,
} from "#runtime/execution/turn.ts"
import type { AgentSides, Callable } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import type { ClientMessage, NewMessage, Queued, QueuedMessage } from "#runtime/store/model.ts"

// Messages section 4: a queued message is stored with its own perspective and payload. Admission let only attachment
// references through, and only the runtime sets subagent_id.
const draftOf = (input: QueuedMessage | ClientMessage): NewMessage => ({
  role: input.role,
  content: input.content,
  status: "completed",
  ...(input.silent === undefined ? {} : { silent: input.silent }),
  ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
  ...((input.attachments ?? []).length === 0 ? {} : { attachments: input.attachments as AttachmentRef[] }),
  ...(input.subagent_id === undefined ? {} : { subagent_id: input.subagent_id }),
})

const resolveQueuedTool = Effect.fnUntraced(function* (
  side: ToolScope,
  thread: ThreadScope,
  entry: Queued & { readonly kind: "tool" },
) {
  const registry = yield* Registry
  const { turn } = side
  const candidates = registry.definitions.filter(
    (candidate) =>
      candidate.qualifiedName === entry.toolName && (entry.toolKind === undefined || entry.toolKind === candidate.kind),
  )
  const definition =
    candidates.find(isFunctionTool) ??
    candidates.find(isPromptTool) ??
    (entry.toolKind === "agent" ? candidates.find(isAgentTool) : undefined)
  const lifecycle =
    entry.toolKind === "lifecycle" && isLifecycleName(entry.toolName)
      ? ({ kind: "lifecycle", name: entry.toolName, caller: "code" } as const)
      : undefined
  const tool: Callable | undefined = lifecycle ?? definition
  const exposed =
    turn.kind === "prompt" ? [...turn.tools.values()].find((candidate) => candidate.tool === definition) : undefined
  const name = exposed?.name ?? definition?.name ?? entry.toolName
  if (tool && tool.kind !== "lifecycle" && !isAgentTool(tool)) {
    const scope = scopeFor(turn, exposed?.entry)
    if (isFunctionTool(tool)) {
      yield* learnToolVariables(scope, tool, thread.secrets)
    } else {
      const promptScope = { ...scope, prompt: tool.value.env }
      const local = yield* learnToolVariables(promptScope, tool, {
        ...thread.secrets,
        declaredText: new Set(),
      })
      learnDefaults(local, promptScope)
    }
  }
  return { tool, exposed, name }
})

// Synthetic calls use the owning side’s role and hooks. A handler has no result prompt.
export const runQueuedTool = (side: ToolScope, thread: ThreadScope, entry: Queued & { readonly kind: "tool" }) =>
  Effect.gen(function* () {
    const { turn, toolContext, write } = side
    const { record, observe, redact } = thread
    const { tool, exposed, name } = yield* resolveQueuedTool(side, thread, entry)
    const argumentsText = JSON.stringify(mapStrings(entry.args, redact, redact))
    const call: ToolCall = {
      id: `queued-${crypto.randomUUID()}`,
      name,
      arguments: { ...entry.args },
      argumentsText,
      problem: tool === undefined ? `The queued tool ${entry.toolName} is no longer defined` : undefined,
    }
    const { message, seq } = yield* commitMessage(
      write,
      {
        role: roleOf(turn.side),
        content: null,
        tool_calls: JSON.stringify([hookCall(call, argumentsText)]),
        status: "completed",
        metadata: { queued: true },
      },
      {
        dequeue: entry.seq,
        ...(turn.kind === "prompt" && { resultPrompt: turn.prompt.qualifiedName }),
        finish: (message) => ({
          ...message,
          tool_calls: JSON.stringify([
            hookCall(call, JSON.stringify(mapStrings(JSON.parse(argumentsText), redact, redact))),
          ]),
        }),
      },
    )
    yield* record("drain", `tool ${name} ${call.id}`)
    yield* observe({ type: "message", message })
    yield* callStarted(write.hooks, call)
    const context = { ...toolContext, callerMessage: message, storedCall: { seq, id: call.id } }
    yield* completeCall(
      side,
      thread,
      seq,
      call,
      tool === undefined
        ? Effect.succeed(toolFailure(call.problem ?? ""))
        : executeTool(context, tool, exposed?.entry, entry.args),
    )
  })

// Client API design note rule 23: a system message is routed and prompts as a user message would. History keeps its role.
export const perspectiveOf = (role: Message["role"]) => (role === "assistant" ? "assistant" : "user")

// A tool queued at rest belongs to the first prompt side, or the first handler if there is no prompt.
export const queueRecipient = (sides: AgentSides, entry: Queued | undefined) => {
  if (entry?.kind === "tool" && entry.side && sides[entry.side].kind !== "human") {
    return sides[entry.side]
  }
  if (entry?.kind !== "message") {
    if (sides.a.kind === "prompt") {
      return sides.a
    }
    return sides.b.kind === "prompt" || sides.a.kind === "human" ? sides.b : sides.a
  }
  const target = perspectiveOf(entry.message.role) === "assistant" ? sides.b : sides.a
  return target.kind === "human" ? sides[otherSide(target.side)] : target
}

export const deliverQueued = Effect.fnUntraced(function* (
  thread: ThreadScope,
  entry: Queued & { kind: "message" },
  deliveredTo?: "a" | "b",
) {
  const draft = draftOf(entry.message)
  const { message, seq } = yield* commitMessage(thread.delivery, draft, {
    dequeue: entry.seq,
    stored: draft.attachments ?? [],
    ...(deliveredTo && { deliveredTo }),
    ...(entry.messageId !== undefined && { reservedId: entry.messageId }),
  })
  yield* thread.record("drain", `message ${message.id}`)
  const current = deliveredTo ? yield* (yield* MessageStore).messageAt(thread.thread.id, seq) : message
  if (!current) {
    return undefined
  }
  yield* thread.observe({ type: "message", message: current })
  return current
})

// Runtime section 3 step 1 and section 9: queued work enters in arrival order, one entry at a time, and each entry
// leaves the queue in the transaction that stores what it delivers. The result says whether the prompt side got
// something to act on: a queued tool, or a message from the other side's perspective.
export const drainQueue = Effect.fnUntraced(function* (side: SideScope, thread: ThreadScope) {
  const { record, run, delivery } = thread
  let drained = false
  let prompted = false
  while (!run.stopAtBoundary() && !run.turns.handoff) {
    const entry = yield* nextDelivery(delivery.threadId, run)
    if (entry === undefined || entry.kind === "agent" || queueRecipient(thread.sides, entry).side !== side.turn.side) {
      break
    }
    drained = true
    if (entry.kind === "tool") {
      yield* runQueuedTool(side, thread, entry)
      prompted = true
      continue
    }
    const message = yield* deliverQueued(thread, entry)
    if (message && perspectiveOf(message.role) !== roleOf(side.turn.side)) {
      prompted = true
    }
  }
  if (!drained) {
    yield* record("drain", "none")
  }
  return prompted
})
