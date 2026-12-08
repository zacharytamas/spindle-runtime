import type { AgentDefinition } from "@standardagents/spec"
import { Effect, Result } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { createSelector } from "#runtime/execution/crossing-files.ts"
import type { HookScope } from "#runtime/execution/hooks.ts"
import { announceChildren } from "#runtime/execution/immediate.ts"
import { newGaps, requiredOf } from "#runtime/execution/scoped-env.ts"
import { type CreateFrame, childRow, transfersAt } from "#runtime/execution/subagents.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { atRest, type ThreadControl } from "#runtime/execution/thread-state.ts"
import { assignedAgent, type Loaded, lookup, type Relationship, relationshipsOf } from "#runtime/execution/turn.ts"
import { nowMicros } from "#runtime/store/database.ts"
import type { EnvRequest } from "#runtime/store/env-requests.ts"
import { classifiedAt, insertChild, SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { everyIndex } from "#runtime/untrusted.ts"

// Server design note rules 45 and 46: what GET and POST do with a bootstrap request. The create runs at rest with the
// parent's secrets and hooks, in the scope the refused call read, through the lifecycle create's own rows, so the
// graph, the redaction and the first message are the ones the refused call would have written.

interface Prepared {
  readonly relationship: Relationship
  readonly child: Loaded<AgentDefinition, "agent">
  readonly files: ReadonlyArray<unknown>
  readonly hooks: HookScope
  readonly control: ThreadControl
  readonly frameFor: (values: ReadonlyMap<string, string>) => CreateFrame
}

// The parent's current agent must still declare the relationship and its target. Undefined when it does not, and the
// request can no longer be completed. The files come from the stored input, which the refusal redacted.
const prepare = Effect.fnUntraced(function* (request: EnvRequest) {
  const threads = yield* ThreadStore
  const thread = yield* threads.getThread(request.parentId)
  const agent = yield* assignedAgent(thread.agentId)
  const config = request.side === "a" ? agent?.value.sideA : agent?.value.sideB
  const relationship = relationshipsOf(config).find((found) => found.name === request.relationship)
  const child = relationship && (yield* lookup("agent", relationship.declared.agent, agent))
  if (agent === undefined || relationship === undefined || child?.qualifiedName !== request.target) return undefined
  const { arguments: given } = request.input
  const files = createSelector(relationship.declared.initAttachmentsProperty, given, given, request.validated)
  if (Result.isFailure(files)) return undefined
  const control = (yield* ThreadSupervisor).control(thread.id)
  const known = new Set(yield* threads.classified(thread.id))
  const { hooks, secrets } = yield* atRest(thread, control, { learn: true, secrets: known })
  const { handoff, tool, prompt } = request.scope
  // tools.ts scopeFor: the handoff entry's record under the calling entry's.
  const scope = { agent: agent.value.env, toolEntry: handoff ? { ...handoff, ...tool } : tool, prompt }
  const frameFor = (values: ReadonlyMap<string, string>): CreateFrame => ({
    parentId: thread.id,
    side: request.side,
    scope,
    secrets,
    callerSecrets: undefined,
    creatorAgent: agent.qualifiedName,
    gaps: newGaps(values),
  })
  return { relationship, child, files: files.success, hooks, control, frameFor } satisfies Prepared
})

// Rule 17 and decision D4: the rows of the request's child, redacted with what the parent classifies when the
// transaction runs and with every value its transfers carry.
const policyOf =
  (prepared: Prepared, frame: CreateFrame, request: EnvRequest, files: ReadonlyArray<unknown>) =>
  (_singleton: string | undefined, sql: SqlClient) =>
    Effect.gen(function* () {
      const classified = yield* classifiedAt(sql, frame.parentId, { values: new Set(), names: frame.secrets.names })
      const transfers = yield* transfersAt(sql, frame, prepared.relationship)
      const secrets = new Set([...classified, ...frame.secrets.values, ...transfers.map((row) => row.value)])
      const { relationship, child } = prepared
      return yield* childRow(
        frame,
        relationship,
        child,
        request.input.name,
        request.validated,
        files,
        secrets,
        transfers,
      )
    })

// Rule 45: GET's names, from a dry run of the child's rows and immediate tree, which the store's savepoint undoes. A
// staged value counts as given.
const dryRun = (prepared: Prepared) => (request: EnvRequest, sql: SqlClient) =>
  Effect.gen(function* () {
    const frame = prepared.frameFor(request.staged ?? new Map())
    const child = yield* policyOf(prepared, frame, request, [])(undefined, sql)
    const { reference } = yield* insertChild(sql, request.parentId, child, yield* nowMicros)
    yield* (child.immediate?.(sql, reference) ?? Effect.void).pipe(
      Effect.catchTag("SubagentEnvRequired", () => Effect.void),
    )
    return { required: requiredOf(frame.gaps), missing: [...frame.gaps.missing] }
  })

export const describeRequest = Effect.fnUntraced(function* (parentId: string, id: string) {
  const store = yield* SubagentStore
  const request = yield* store.readRequest(parentId, id)
  if (request === undefined) return "unknown" as const
  const prepared = yield* prepare(request)
  return yield* store.describeRequest(parentId, id, prepared && dryRun(prepared))
})

// Rule 46: the posted values fill the names the graph misses, and every posted name must be one the graph requires. A
// blocking relationship's wait belongs to the flow that asked, when that flow still holds the parent.
const planOf =
  (prepared: Prepared) => (request: EnvRequest, staged: ReadonlyMap<string, string>, flowId: string | null) => {
    const frame = prepared.frameFor(staged)
    const asking = prepared.relationship.declared.blocking === true && flowId !== null && flowId === request.ownerFlow
    return {
      policy: policyOf(prepared, frame, request, prepared.files),
      wait: asking
        ? { waitId: crypto.randomUUID(), origin: { flowId, waiters: [flowId] }, secretNames: frame.secrets.names }
        : undefined,
      accepts: () => {
        const required = new Set(requiredOf(frame.gaps))
        return everyIndex([...staged.keys()], (name) => required.has(name))
      },
    }
  }

// Defect 18: the hooks and the child's start run after the commit, as a create's do. A hook's failure leaves the child.
export const bootRequest = Effect.fnUntraced(function* (
  parentId: string,
  id: string,
  values: Readonly<Record<string, string>> | undefined,
) {
  const store = yield* SubagentStore
  const request = yield* store.readRequest(parentId, id)
  if (request === undefined) return "unknown" as const
  const prepared = yield* prepare(request)
  const booted = yield* store.bootRequest(parentId, id, values, prepared && planOf(prepared))
  if (typeof booted === "string" || prepared === undefined) return booted
  const { reference } = booted
  const spawned = "spawned" in booted ? booted.spawned : []
  const { control, hooks } = prepared
  yield* Effect.forEach([reference, ...spawned], (child) => control.of(child).wake, { concurrency: 1, discard: true })
  yield* announceChildren(hooks, [reference]).pipe(
    Effect.catchTag("SetupError", () =>
      Effect.logWarning(`bootstrap thread ${parentId} after_subagent_created refused`),
    ),
  )
  return { reference }
})
