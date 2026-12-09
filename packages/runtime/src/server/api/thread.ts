import type { AgentDefinition } from "@standardagents/spec"
import { Data, Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { threadProjector } from "#runtime/execution/projection.ts"
import { assignedAgent } from "#runtime/execution/turn.ts"
import { microseconds, wholeSeconds } from "#runtime/server/time.ts"
import type { Thread } from "#runtime/store/model.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Client API design note rule 13: a stable identifier that holds a classified value refuses its record, so the read
// answers 500 rather than send a changed id.
class Unpublishable extends Data.TaggedError("Unpublishable") {}

type Projector = Effect.Success<ReturnType<typeof threadProjector>>

const backingOf = (side: AgentDefinition["sideA"]) =>
  side.human === true
    ? "human"
    : typeof side.prompt === "string"
      ? "prompt"
      : typeof side.handler === "string"
        ? "handler"
        : undefined

// Client API section 8 item 3: null when the thread's agent definition is no longer available. title is the agent's
// title, or its name (section 5 item 3). Labels are projected with the thread's secret set (rule 13).
const agentOf = Effect.fnUntraced(function* (thread: Thread, project: Projector) {
  const agent = yield* assignedAgent(thread.agentId)
  if (agent === undefined) return null
  const { title, name, description, icon, sideA, sideB } = agent.value
  const [a, b] = [backingOf(sideA), backingOf(sideB)]
  if (a === undefined || b === undefined) return null
  return {
    id: thread.agentId,
    title: project.text(title ?? name),
    ...(description !== undefined && { description: project.text(description) }),
    ...(icon !== undefined && { icon: project.text(icon) }),
    side_a_backing: a,
    side_b_backing: b,
  }
})

// Client API section 8 and design note rules 8, 11, 12, and 16: the stored row, read the same on a terminated thread.
// user_id is the owner. created_at is whole seconds, and terminated and since stay microseconds. status is the stored
// row's, which equals state.status(), and its reason is sent unmapped.
export const threadRead = Effect.fnUntraced(function* (thread: Thread) {
  const project = yield* threadProjector(thread.id)
  const identifiers = [thread.id, thread.agentId, thread.parentId, thread.owner]
  if (someIndex(identifiers, (id) => id !== null && project.classifies(id))) return yield* new Unpublishable()
  const { state, since, reason } = thread.status
  const body = {
    thread: {
      id: thread.id,
      agent_id: thread.agentId,
      user_id: thread.owner,
      tags: thread.tags.map(project.text),
      parent: thread.parentId,
      terminated: thread.terminated === null ? null : microseconds(thread.terminated),
      created_at: wholeSeconds(thread.createdAt),
    },
    agent: yield* agentOf(thread, project),
    status: { state, since: microseconds(since), reason },
  }
  return HttpServerResponse.jsonUnsafe(body, { status: 200 })
})
