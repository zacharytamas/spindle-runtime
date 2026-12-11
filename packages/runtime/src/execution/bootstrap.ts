import type { AgentDefinition } from "@standardagents/spec"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { itemsOf } from "#runtime/execution/crossing-files.ts"
import { flagEnabled } from "#runtime/execution/env.ts"
import type { EnvScope } from "#runtime/execution/env.ts"
import type { HookScope } from "#runtime/execution/hooks.ts"
import { announceChildren } from "#runtime/execution/immediate.ts"
import { transferMembers, transferRows } from "#runtime/execution/redact.ts"
import { newGaps, requiredOf } from "#runtime/execution/scoped-env.ts"
import { childRow, transfersAt } from "#runtime/execution/subagents.ts"
import type { CreateFrame } from "#runtime/execution/subagents.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import type { ThreadControl } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { assignedAgent, lookup, relationshipsOf } from "#runtime/execution/turn.ts"
import type { Loaded, Relationship } from "#runtime/execution/turn.ts"
import { nowMicros } from "#runtime/store/database.ts"
import type { EnvRequest, RequestEdge } from "#runtime/store/env-requests.ts"
import { classifiedAt, envRowsAt, insertChild, SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { everyIndex } from "#runtime/untrusted.ts"

// Server design note rules 45 and 46: what GET and POST do with a bootstrap request. The create runs at rest with the
// parent's secrets and hooks, in the scope the refused call read, through the lifecycle create's own rows, so the
// graph, the redaction and the first message are the ones the refused call would have written.

interface Prepared {
  readonly relationship: Relationship
  readonly child: Loaded<AgentDefinition, "agent">
  readonly files: readonly unknown[]
  readonly hooks: HookScope
  readonly control: ThreadControl
  readonly frameFor: (values: ReadonlyMap<string, string>) => CreateFrame
  // Rule 7: the scope the refused call's view read the relationship's flag in.
  readonly view: EnvScope
}

// The parent's current agent must still declare the relationship and its target. Undefined when it does not, and the
// request can no longer be completed. Fix round 1, F8: the files are the selector the caller named, which the request
// kept sealed, so a path resolves at boot as a create's does and a reference keeps its version.
const prepare = Effect.fnUntraced(function* (request: EnvRequest) {
  const threads = yield* ThreadStore
  const thread = yield* threads.getThread(request.parentId)
  const agent = yield* assignedAgent(thread.agentId)
  const config = request.side === "a" ? agent?.value.sideA : agent?.value.sideB
  const relationship = relationshipsOf(config).find((found) => found.name === request.relationship)
  const child = relationship && (yield* lookup("agent", relationship.declared.agent, agent))
  if (agent === undefined || relationship === undefined || child?.qualifiedName !== request.target) {
    return undefined
  }
  // Fix round 2, F8: a request of the previous format names files in its arguments without the sealed selector, so no
  // boot can copy exactly what its caller named. An ended request's input is empty.
  const property = relationship.declared.initAttachmentsProperty
  if (property !== undefined && request.files.length === 0 && itemsOf(request.input.arguments?.[property]).length > 0) {
    return undefined
  }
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
  const view = { agent: agent.value.env, toolEntry: handoff, prompt }
  return { relationship, child, files: request.files, hooks, control, frameFor, view } satisfies Prepared
})

// Rule 17 and decision D4: the rows of the request's child, redacted with what the parent classifies when the
// transaction runs and with every value its transfers carry. Fix round 2 and Codex PRRT_kwDOV8Uz-c7BB7H9: and with
// every value the request holds, a deeper edge's included, which the immediate tree inherits as known. Only the edge a
// value fills transfers it.
const policyOf =
  (prepared: Prepared, frame: CreateFrame, request: EnvRequest, files: readonly unknown[]) =>
  (_singleton: string | undefined, sql: SqlClient) =>
    Effect.gen(function* () {
      const classified = yield* classifiedAt(sql, frame.parentId, { values: new Set(), names: frame.secrets.names })
      const transfers = yield* transfersAt(sql, frame, prepared.relationship, prepared.child.qualifiedName)
      // M7-3b fix round 1, finding 2: a posted value is transferred under its name, so rule 19 redacts a short one.
      const posted = transferMembers(frame.gaps.values)
      const secrets = new Set([...classified, ...frame.secrets.values, ...transferRows(transfers), ...posted])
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

// Fix round 1, F1: the direct relationship is still switched on, read in the refused call's view with the parent's rows
// as the transaction reads them.
const enabledAt = (sql: SqlClient, prepared: Prepared, frame: CreateFrame) => {
  const flag = prepared.relationship.declared.optional
  if (typeof flag !== "string") {
    return Effect.succeed(true)
  }
  return Effect.flatMap(envRowsAt(sql, frame.parentId), (rows) => {
    const found = new Map(rows.map((row) => [row.name, row]))
    return flagEnabled(prepared.view, flag, { ...frame.secrets, threadEnv: (name) => Effect.succeed(found.get(name)) })
  })
}

// Fix round 1, F1: a graph is the recorded one when it has the same edges, each with its path, side, target and names.
const graphKey = (edges: readonly RequestEdge[]) =>
  JSON.stringify(
    edges.map((edge) => JSON.stringify([edge.path, edge.side, edge.target, [...edge.names].toSorted()])).toSorted(),
  )

// Rules 45 and 46: a dry run of the child's rows and immediate tree with the given values, which the store's savepoint
// undoes, and the graph it read.
const graphOf = (prepared: Prepared, request: EnvRequest, values: ReadonlyMap<string, string>, sql: SqlClient) =>
  Effect.gen(function* () {
    const frame = prepared.frameFor(values)
    const child = yield* policyOf(prepared, frame, request, [])(undefined, sql)
    const { reference } = yield* insertChild(sql, request.parentId, child, yield* nowMicros)
    yield* (child.immediate?.(sql, reference) ?? Effect.void).pipe(
      Effect.catchTag("SubagentEnvRequired", () => Effect.void),
    )
    return frame.gaps
  })

// Fix round 1, F1: undefined when the request's binding no longer holds, because the relationship was switched off or
// the graph is not the one the refusal recorded, so nothing boots against declarations the request never saw. Fix round
// 2, F1: the binding is read without the request's values, as the refusal read it, so an edge that a value switches on
// is no drift. The names come from a second walk with the values, which may need more of them.
const walk = (prepared: Prepared, request: EnvRequest, values: ReadonlyMap<string, string>) => (sql: SqlClient) =>
  Effect.gen(function* () {
    if (!(yield* enabledAt(sql, prepared, prepared.frameFor(new Map())))) {
      return undefined
    }
    const recorded = yield* graphOf(prepared, request, new Map(), sql)
    if (graphKey(recorded.edges) !== graphKey(request.scope.edges)) {
      return undefined
    }
    return values.size === 0 ? recorded : yield* graphOf(prepared, request, values, sql)
  })

// Rule 45: GET's names. A staged value counts as given.
const dryRun = (prepared: Prepared) => (request: EnvRequest, sql: SqlClient) =>
  Effect.map(
    walk(prepared, request, request.staged ?? new Map())(sql),
    (gaps) => gaps && { required: requiredOf(gaps), missing: [...gaps.missing] },
  )

export const describeRequest = Effect.fnUntraced(function* (parentId: string, id: string) {
  const store = yield* SubagentStore
  const request = yield* store.readRequest(parentId, id)
  if (request === undefined) {
    return "unknown" as const
  }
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
      bound: (sql: SqlClient) => Effect.map(walk(prepared, request, new Map())(sql), (gaps) => gaps !== undefined),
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
// Fix round 1, F6: POST answers at the commit. The start and the hooks run in the supervisor's scope, so the request's
// deadline and its client's disconnect never wait for them or cut them short.
export const bootRequest = Effect.fnUntraced(function* (
  parentId: string,
  id: string,
  values: Readonly<Record<string, string>> | undefined,
) {
  const store = yield* SubagentStore
  const request = yield* store.readRequest(parentId, id)
  if (request === undefined) {
    return "unknown" as const
  }
  const prepared = yield* prepare(request)
  const booted = yield* store.bootRequest(parentId, id, values, prepared && planOf(prepared))
  if (typeof booted === "string" || prepared === undefined) {
    return booted
  }
  const { reference } = booted
  const spawned = "spawned" in booted ? booted.spawned : []
  const { control, hooks } = prepared
  const wakes = Effect.forEach([reference, ...spawned], (child) => control.of(child).wake, {
    concurrency: 1,
    discard: true,
  })
  const announced = announceChildren(hooks, [reference]).pipe(
    Effect.catchTag("SetupError", () =>
      Effect.logWarning(`bootstrap thread ${parentId} after_subagent_created refused`),
    ),
  )
  yield* (yield* ThreadSupervisor).background(parentId, Effect.andThen(wakes, announced))
  return { reference }
})
