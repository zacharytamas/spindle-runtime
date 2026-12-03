import type { AttachmentRef } from "@standardagents/spec"
import { Effect } from "effect"
import { learnDefaults } from "#runtime/execution/env.ts"
import { commitMessage } from "#runtime/execution/messages.ts"
import { mapStrings } from "#runtime/execution/redact.ts"
import type { SideScope, ThreadScope, ToolScope } from "#runtime/execution/step.ts"
import { callStarted, completeCall, hookCall } from "#runtime/execution/tool-lifecycle.ts"
import { executeTool, learnToolVariables, scopeFor, type ToolCall, toolFailure } from "#runtime/execution/tools.ts"
import {
  type AgentSides,
  type Callable,
  isAgentTool,
  isFunctionTool,
  isLifecycleName,
  otherSide,
  roleOf,
} from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import type { NewMessage, Queued, QueuedMessage } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"

// Messages section 4: a queued message is stored with its own perspective and payload. Admission let only attachment
// references through, and only the runtime sets subagent_id.
const draftOf = (input: QueuedMessage): NewMessage => ({
  role: input.role,
  content: input.content,
  status: "completed",
  ...(input.silent === undefined ? {} : { silent: input.silent }),
  ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
  ...((input.attachments ?? []).length === 0 ? {} : { attachments: input.attachments as Array<AttachmentRef> }),
  ...(input.subagent_id === undefined ? {} : { subagent_id: input.subagent_id }),
})

// Synthetic calls use the owning side’s role and hooks. A handler has no result prompt.
export const runQueuedTool = (side: ToolScope, thread: ThreadScope, entry: Queued & { readonly kind: "tool" }) =>
  Effect.gen(function* () {
    const registry = yield* Registry
    const { turn, toolContext, write } = side
    const { record, observe, redact } = thread
    const candidates = registry.definitions.filter(
      (candidate) =>
        candidate.qualifiedName === entry.toolName &&
        (entry.toolKind === undefined || entry.toolKind === candidate.kind),
    )
    const definition =
      candidates.find(isFunctionTool) ??
      candidates.find((candidate) => candidate.kind === "prompt" && Object.hasOwn(candidate, "value")) ??
      (entry.toolKind === "agent" ? candidates.find(isAgentTool) : undefined)
    const lifecycle =
      entry.toolKind === "lifecycle" && isLifecycleName(entry.toolName)
        ? ({ kind: "lifecycle", name: entry.toolName, caller: "code" } as const)
        : undefined
    const tool =
      lifecycle ??
      (definition?.kind === "prompt" || definition?.kind === "agent"
        ? (definition as Callable)
        : isFunctionTool(definition)
          ? definition
          : undefined)
    const exposed =
      turn.kind === "prompt" ? [...turn.tools.values()].find((candidate) => candidate.tool === definition) : undefined
    const name = exposed?.name ?? definition?.name ?? entry.toolName
    if (tool && tool.kind !== "lifecycle" && !isAgentTool(tool)) {
      const scope = scopeFor(turn, exposed?.entry)
      if (isFunctionTool(tool)) yield* learnToolVariables(scope, tool, thread.secrets)
      else {
        const promptScope = { ...scope, prompt: tool.value.env }
        const local = yield* learnToolVariables(promptScope, tool, {
          ...thread.secrets,
          declaredText: new Set(),
        })
        learnDefaults(local, promptScope)
      }
    }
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
    yield* completeCall(
      side,
      thread,
      seq,
      call,
      tool === undefined
        ? Effect.succeed(toolFailure(call.problem ?? ""))
        : executeTool(
            { ...toolContext, callerMessage: message, storedCall: { seq, id: call.id } },
            tool,
            exposed?.entry,
            entry.args,
          ),
    )
  })

// A tool queued at rest belongs to the first prompt side, or the first handler if there is no prompt.
export function queueRecipient(sides: AgentSides, entry: Queued | undefined) {
  if (entry?.kind === "tool" && entry.side && sides[entry.side].kind !== "human") return sides[entry.side]
  if (entry?.kind !== "message") {
    if (sides.a.kind === "prompt") return sides.a
    return sides.b.kind === "prompt" || sides.a.kind === "human" ? sides.b : sides.a
  }
  const target = entry.message.role === "user" ? sides.a : sides.b
  return target.kind === "human" ? sides[otherSide(target.side)] : target
}

export const deliverQueued = Effect.fnUntraced(function* (
  thread: ThreadScope,
  entry: Queued & { kind: "message" },
  deliveredTo?: "a" | "b",
) {
  const { message, seq } = yield* commitMessage(thread.delivery, draftOf(entry.message), {
    dequeue: entry.seq,
    ...(deliveredTo && { deliveredTo }),
  })
  yield* thread.record("drain", `message ${message.id}`)
  const current = deliveredTo ? yield* (yield* MessageStore).messageAt(thread.thread.id, seq) : message
  if (!current) return undefined
  yield* thread.observe({ type: "message", message: current })
  return current
})

// Runtime section 3 step 1 and section 9: queued work enters in arrival order, one entry at a time, and each entry
// leaves the queue in the transaction that stores what it delivers. The result says whether the prompt side got
// something to act on: a queued tool, or a message from the other side's perspective.
export const drainQueue = Effect.fnUntraced(function* (side: SideScope, thread: ThreadScope) {
  const { record, run, delivery } = thread
  const runStore = yield* RunStore
  let drained = false
  let prompted = false
  while (!run.stopAtBoundary() && !run.turns.handoff) {
    const entry = yield* runStore.nextQueued(delivery.threadId, { flowId: run.flowId })
    if (entry === undefined || entry.kind === "agent" || queueRecipient(thread.sides, entry).side !== side.turn.side)
      break
    drained = true
    if (entry.kind === "tool") {
      yield* runQueuedTool(side, thread, entry)
      prompted = true
      continue
    }
    const message = yield* deliverQueued(thread, entry)
    if (message && message.role !== roleOf(side.turn.side)) prompted = true
  }
  if (!drained) yield* record("drain", "none")
  return prompted
})
