import { Data, Effect, Schema } from "effect"
import { HttpServerResponse } from "effect/http"
import { backingOf } from "#runtime/execution/creatable.ts"
import { threadProjector } from "#runtime/execution/projection.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { assignedAgent } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"
import { jsonBody } from "#runtime/server/body.ts"
import { microseconds, wholeSeconds } from "#runtime/server/time.ts"
import type { KeyCaller } from "#runtime/store/keys.ts"
import { loneSurrogate } from "#runtime/store/model.ts"
import type { Thread } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Client API design note rule 13: a stable identifier that holds a classified value refuses its record, so the read
// answers 500 rather than send a changed id.
export class Unpublishable extends Data.TaggedError("Unpublishable") {}

type Projector = Effect.Success<ReturnType<typeof threadProjector>>

// Client API section 8 item 3: null when the thread's agent definition is no longer available. title is the agent's
// title, or its name (section 5 item 3). Labels are projected with the thread's secret set (rule 13).
const agentOf = Effect.fnUntraced(function* (thread: Thread, project: Projector) {
  const agent = yield* assignedAgent(thread.agentId)
  if (agent === undefined) {
    return null
  }
  const { title, name, description, icon, sideA, sideB } = agent.value
  const [a, b] = [backingOf(sideA), backingOf(sideB)]
  if (a === undefined || b === undefined) {
    return null
  }
  return {
    id: thread.agentId,
    title: project.text(title ?? name),
    ...(description !== undefined && { description: project.text(description) }),
    ...(icon !== undefined && { icon: project.text(icon) }),
    side_a_backing: a,
    side_b_backing: b,
  }
})

// Rule 13: a record whose stable identifiers hold a classified value is refused.
export const publishable = Effect.fnUntraced(function* (thread: Thread) {
  const project = yield* threadProjector(thread.id)
  const identifiers = [thread.id, thread.agentId, thread.parentId, thread.owner]
  if (someIndex(identifiers, (id) => id !== null && project.classifies(id))) {
    return yield* new Unpublishable()
  }
  return project
})

// Rules 8, 11, and 13: the stored row's fields that a read and a listing entry share. user_id is the owner, created_at
// is whole seconds, and terminated stays microseconds.
export const threadFields = (thread: Thread, project: Projector) => ({
  id: thread.id,
  agent_id: thread.agentId,
  user_id: thread.owner,
  tags: thread.tags.map(project.text),
  parent: thread.parentId,
  terminated: thread.terminated === null ? null : microseconds(thread.terminated),
  created_at: wholeSeconds(thread.createdAt),
})

// Client API section 8 and design note rules 8, 11, 12, and 16: the stored row, read the same on a terminated thread.
// user_id is the owner. created_at is whole seconds, and terminated and since stay microseconds. status is the stored
// row's, which equals state.status(), and its reason is sent unmapped.
export const threadRead = Effect.fnUntraced(function* (thread: Thread) {
  const project = yield* publishable(thread)
  const { state, since, reason } = thread.status
  const body = {
    thread: threadFields(thread, project),
    agent: yield* agentOf(thread, project),
    status: { state, since: microseconds(since), reason },
  }
  return HttpServerResponse.jsonUnsafe(body, { status: 200 })
})

// Rule 21 and decision "Limits": at most 100 tags, each of at most 256 code points, counted as Array.from counts them.
const Tags = Schema.Array(Schema.String.check(Schema.makeFilter((tag: string) => [...tag].length <= 256))).check(
  Schema.isMaxLength(100),
)
// A name with a lone surrogate cannot be stored as written, as setEnv refuses one. A refined record key would drop such
// a name silently, so the whole record is checked and refused instead.
const Env = Schema.Record(Schema.String, Schema.String).check(
  Schema.makeFilter(
    (env: Readonly<Record<string, string>>) => !someIndex(Object.keys(env), (name) => loneSurrogate.test(name)),
  ),
)
const createBody = jsonBody(
  Schema.Struct({
    agent_id: Schema.String,
    tags: Schema.optionalKey(Tags),
    env: Schema.optionalKey(Env),
  }),
)
const updateBody = jsonBody(Schema.Struct({ tags: Tags }))

class AgentNotFound extends Data.TaggedError("AgentNotFound") {}

// Client API section 6 and design note rules 14 and 15: the owner is the caller, whatever the body says. An id outside
// the creatable set answers 404. The startup fact admitted {}, which the root stores as given (B9).
export const threadCreate = Effect.fnUntraced(function* (caller: KeyCaller, bytes: Uint8Array, deadline: bigint) {
  const { agent_id, tags, env } = yield* createBody(bytes)
  if (!(yield* Registry).facts.creatable.has(agent_id)) {
    return yield* new AgentNotFound()
  }
  const root = { arguments: {}, admitted: true, owner: caller.id, tags, env, deadline }
  const thread = yield* createThread(agent_id, root)
  // Rule 13: env or a birth hook can classify a value the new ids hold, which a projection would change.
  const project = yield* threadProjector(thread.id)
  if (someIndex([thread.id, thread.agentId], project.classifies)) {
    return yield* new Unpublishable()
  }
  return HttpServerResponse.jsonUnsafe({ threadId: thread.id, agent_id }, { status: 200 })
})

// Client API section 9 and design note rules 12, 13, and 21: tags are replaced, a terminated thread's included, and the
// answer is projected with the thread's current secret set.
export const threadUpdate = Effect.fnUntraced(function* (threadId: string, bytes: Uint8Array) {
  const { tags } = yield* updateBody(bytes)
  // The row the update wrote, never the one admission read: a handoff while the body arrived changes agent_id. A row
  // that cannot be published keeps its earlier tags.
  let project: Projector | undefined
  const thread = yield* ThreadStore.use((store) =>
    store.setTags(threadId, tags, (row) =>
      Effect.map(publishable(row), (projector) => {
        project = projector
      }),
    ),
  )
  if (project === undefined) {
    return yield* new Unpublishable()
  }
  const body = {
    id: thread.id,
    agent_id: thread.agentId,
    user_id: thread.owner,
    tags: thread.tags.map(project.text),
    created_at: wholeSeconds(thread.createdAt),
  }
  return HttpServerResponse.jsonUnsafe(body, { status: 200 })
})
