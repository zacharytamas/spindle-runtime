import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { backingOf } from "#runtime/execution/creatable.ts"
import { assignedAgent } from "#runtime/execution/turn.ts"
import { countOf } from "#runtime/server/api/messages.ts"
import { publishable } from "#runtime/server/api/thread.ts"
import { microseconds, wholeSeconds } from "#runtime/server/time.ts"
import type { KeyCaller } from "#runtime/store/keys.ts"
import { listThreads } from "#runtime/store/listing.ts"
import type { Thread } from "#runtime/store/model.ts"

// Client API section 7 and design note rule 18: Spindle's largest listing page. A larger limit is read as this one
// (DIVERGENCES.md).
const MAX_PAGE = 1000

type Listed = Effect.Success<ReturnType<typeof listThreads>>["threads"][number]
type Projector = Effect.Success<ReturnType<typeof publishable>>

// Section 7 item 8: title is the agent's title, or its name. With the definition gone, name and title are the stored
// agent id. Labels are projected with the thread's secret set (rule 13).
const agentOf = Effect.fnUntraced(function* (thread: Thread, project: Projector) {
  const agent = yield* assignedAgent(thread.agentId)
  if (agent === undefined) return { name: thread.agentId, title: thread.agentId }
  const { title, name, description, icon, sideA, sideB } = agent.value
  const [a, b] = [backingOf(sideA), backingOf(sideB)]
  return {
    name: project.text(name),
    title: project.text(title ?? name),
    ...(description !== undefined && { description: project.text(description) }),
    ...(icon !== undefined && { icon: project.text(icon) }),
    ...(a !== undefined && { side_a_backing: a }),
    ...(b !== undefined && { side_b_backing: b }),
  }
})

// Section 7 and rules 11, 13, and 19: each entry is projected with its own thread's current secret set, and a stable
// identifier that would redact refuses the page. status is the run state alone (section 7 item 9).
const entryOf = Effect.fnUntraced(function* ({ thread, lastActivityAt, preview, previewAt }: Listed) {
  const project = yield* publishable(thread)
  const { state, reason } = thread.status
  return {
    id: thread.id,
    agent_id: thread.agentId,
    user_id: thread.owner,
    tags: thread.tags.map(project.text),
    parent: thread.parentId,
    terminated: thread.terminated === null ? null : microseconds(thread.terminated),
    created_at: wholeSeconds(thread.createdAt),
    last_activity_at: wholeSeconds(lastActivityAt),
    last_message_preview: project.preview(preview),
    last_message_at: previewAt === null ? null : wholeSeconds(previewAt),
    status: state,
    status_reason: state === "failed" ? reason : null,
    agent: yield* agentOf(thread, project),
  }
})

// Client API section 7 and design note rules 7 and 18: an admin key lists every live thread, children and ownerless
// trees included, and an owner key the threads it owns.
export const threadList = Effect.fnUntraced(function* (caller: KeyCaller, query: URLSearchParams) {
  const page = yield* listThreads({
    limit: Math.min(yield* countOf(query, "limit", 50), MAX_PAGE),
    offset: yield* countOf(query, "offset", 0),
    owner: caller.scope === "admin" ? undefined : caller.id,
    agentId: query.get("agent_id") ?? undefined,
  })
  const threads = yield* Effect.forEach(page.threads, entryOf, { concurrency: 1 })
  return HttpServerResponse.jsonUnsafe({ threads, total: page.total, hasMore: page.hasMore }, { status: 200 })
})
