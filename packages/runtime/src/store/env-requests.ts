import { Context, Data, Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { ENV_REQUEST_TTL_MS } from "#runtime/server/defaults.ts"
import { json, nowMicros, unyielding } from "#runtime/store/database.ts"
import type { Database } from "#runtime/store/database.ts"
import { external } from "#runtime/store/model.ts"
import { text, textColumn } from "#runtime/store/schema.ts"
import type { Text } from "#runtime/store/schema.ts"
import {
  openRequestFiles,
  openRequestScope,
  openRequestValues,
  sealRequestFiles,
  sealRequestScope,
  sealRequestValues,
} from "#runtime/store/sealed.ts"
import type { CreateChild, NewChild, NewWait } from "#runtime/store/SubagentStore.ts"

// Server design note section 11, rules 44 to 46: the requests that refused creates leave, the transaction that boots
// one, and the sweeps that end them. Migration 0023 holds the rows.

// The brief's decision: a request lives 24 hours unless serve --env-request-ttl sets another lifetime, in milliseconds.
export const EnvRequestTtl = Context.Reference<number>("spindle/EnvRequestTtl", {
  defaultValue: () => ENV_REQUEST_TTL_MS,
})

// One edge of a create's graph: its relationship names from the creating parent, the side that declares the last one,
// the qualified agent it creates, and the names it transfers.
export interface RequestEdge {
  readonly path: readonly string[]
  readonly side: "a" | "b"
  readonly target: string
  readonly names: readonly string[]
}

type Record_ = Readonly<Record<string, string>> | undefined
const PARTS = ["handoff", "prompt", "tool"] as const
type Part = (typeof PARTS)[number]

// The refused call's scope: the handoff entry, prompt and tool entry records it read, and its graph.
export interface RequestScope extends Readonly<Record<Part, Record_>> {
  readonly edges: readonly RequestEdge[]
}

export interface NewRequest {
  readonly side: "a" | "b"
  readonly relationship: string
  readonly target: string
  readonly ownerFlow: string | null
  readonly scope: RequestScope
  // Fix round 1, F3: the input and the validated arguments, redacted with the create transaction's full set.
  readonly input: Readonly<Record<string, unknown>>
  readonly validated: Readonly<Record<string, unknown>>
  // Fix round 1, F8: the attachment selector as the caller named it, which the row keeps sealed.
  readonly files: readonly unknown[]
}

export interface EnvRequest extends Omit<NewRequest, "input"> {
  readonly id: string
  readonly parentId: string
  readonly input: { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> }
  // Values a transaction staged and left, which GET reads as given.
  readonly staged: ReadonlyMap<string, string> | undefined
}

interface RequestRow {
  readonly id: string
  readonly parent_id: string
  readonly owner_agent: string
  readonly owner_flow: string | null
  readonly side: "a" | "b"
  readonly relationship: string
  readonly target: string
  readonly scope_json: string
  readonly input_json: string
  readonly validated_json: string
  readonly status: "pending" | "consumed" | "expired"
  readonly expires_at: number
  readonly sealed_values: string | null
}

// Rule 44: the row of one refused create, in that create's transaction, with the parent's agent as the transaction
// reads it. Its scope's records and its attachment selector are sealed. Its values are null until a POST stages them.
export const insertRequest = (sql: SqlClient, parentId: string, request: NewRequest) =>
  Effect.gen(function* () {
    const id = crypto.randomUUID()
    const [owner] = yield* sql<{ agent_id: Text }>`SELECT ${sql.literal(textColumn("agent_id"))} FROM threads
      WHERE id = ${parentId}`
    const now = yield* nowMicros
    const sealed = (part: Part) => {
      const record = request.scope[part]
      return record === undefined ? null : sealRequestScope(sql, id, part, record)
    }
    const scope = {
      handoff: sealed("handoff"),
      prompt: sealed("prompt"),
      tool: sealed("tool"),
      edges: request.scope.edges,
    }
    yield* sql`INSERT INTO env_requests ${sql.insert({
      id,
      parent_id: parentId,
      owner_agent: owner === undefined ? "" : text(owner.agent_id),
      owner_flow: request.ownerFlow,
      side: request.side,
      relationship: request.relationship,
      target: request.target,
      scope_json: yield* json("the request scope", scope),
      input_json: yield* json("the create input", {
        ...request.input,
        ...(request.files.length > 0 && { files: sealRequestFiles(sql, id, request.files) }),
      }),
      validated_json: yield* json("the validated arguments", request.validated),
      status: "pending",
      created_at: now,
      expires_at: now + (yield* EnvRequestTtl) * 1000,
      sealed_values: null,
    })}`
    return id
  })

// The brief's one-edge seed names no target, and the row's target is the direct edge's.
const edgesOf = (row: RequestRow, edges: readonly (Omit<RequestEdge, "target"> & { target?: string })[]) =>
  edges.map((edge) => ({ ...edge, target: edge.target ?? (edge.path.length === 1 ? row.target : "") }))

const decode = (sql: SqlClient, row: RequestRow): EnvRequest => {
  const stored: Record<Part, string | null> & { edges: Parameters<typeof edgesOf>[1] } = JSON.parse(row.scope_json)
  const part = (name: Part) => {
    const envelope = stored[name]
    return envelope === null ? undefined : openRequestScope(sql, row.id, name, envelope)
  }
  const { files, ...input } = JSON.parse(row.input_json)
  return {
    id: row.id,
    parentId: row.parent_id,
    ownerFlow: row.owner_flow,
    side: row.side,
    relationship: row.relationship,
    target: row.target,
    scope: { handoff: part("handoff"), prompt: part("prompt"), tool: part("tool"), edges: edgesOf(row, stored.edges) },
    input,
    validated: JSON.parse(row.validated_json),
    files: typeof files === "string" ? openRequestFiles(sql, row.id, files) : [],
    staged: row.sealed_values === null ? undefined : openRequestValues(sql, row.id, row.sealed_values),
  }
}

const rowOf = (sql: SqlClient, parentId: string, id: string) =>
  Effect.map(
    sql<RequestRow>`SELECT * FROM env_requests WHERE id = ${id} AND parent_id = ${parentId}`,
    (rows) => rows[0],
  )

// Defect 19: an ended request keeps its row, so a POST can tell a replay from an unknown id, and loses its values. Fix
// round 1, F3: it loses its input too, which redaction cannot clear of a short classified value.
const cleared = "input_json = '{}', validated_json = '{}', sealed_values = NULL"
const end = (sql: SqlClient, where: ReturnType<SqlClient["and"]>) =>
  sql`UPDATE env_requests SET status = 'expired', ${sql.literal(cleared)} WHERE status = 'pending' AND ${where}`

// A handoff, a replacement, a terminal settlement or a termination of the parent ends its requests. A lost flow ends
// only the requests it made. An idle yield ends none, because a parent at rest may still wait for a human's values.
export const endRequests = (sql: SqlClient, threadId: string, flowId?: string) =>
  end(sql, sql.and([sql`parent_id = ${threadId}`, ...(flowId === undefined ? [] : [sql`owner_flow = ${flowId}`])]))

// Fix round 1, F2: a loss ends the lost flow's requests even when it closes the session, and leaves those of another flow
// or of the parent at rest. Any other closing settlement ends them all.
export const endSettled = (sql: SqlClient, threadId: string, flowId: string | null, closed: boolean, lost: boolean) => {
  if (lost) {
    return flowId === null ? Effect.void : endRequests(sql, threadId, flowId)
  }
  return closed ? endRequests(sql, threadId) : Effect.void
}

type Ended = "unknown" | "conflict" | "expired"

// Rule 46: a request stands while it is pending, before its deadline, and its parent lives under the agent that made
// it. Anything else ends it here, in the caller's transaction. An ended row past its deadline reads as expired.
const standing = (sql: SqlClient, parentId: string, id: string) =>
  Effect.gen(function* () {
    const now = yield* nowMicros
    const row = yield* rowOf(sql, parentId, id)
    if (row === undefined) {
      return "unknown" as Ended
    }
    const late = now >= row.expires_at
    if (row.status !== "pending") {
      return (row.status === "expired" && late ? "expired" : "conflict") as Ended
    }
    const [parent] = yield* sql<{ agent_id: Text; terminated_at: number | null }>`
      SELECT ${sql.literal(textColumn("agent_id"))}, terminated_at FROM threads WHERE id = ${parentId}`
    const changed = parent === undefined || parent.terminated_at !== null || text(parent.agent_id) !== row.owner_agent
    if (!late && !changed) {
      return decode(sql, row)
    }
    yield* end(sql, sql.and([sql`id = ${id}`]))
    return (late ? "expired" : "conflict") as Ended
  })

// What a POST's create needs from its caller: the policy that writes the child with the staged values, the wait of a
// blocking relationship whose asking flow still holds the parent, and whether every posted name is in the graph. Fix
// round 1, F1: bound is a dry run of the same create, true while the request's binding still holds.
export interface BootPlan<E, R> {
  readonly policy: (singleton: string | undefined, sql: SqlClient) => Effect.Effect<NewChild, E, R>
  readonly wait?: NewWait | undefined
  readonly accepts: () => boolean
  readonly bound: (sql: SqlClient) => Effect.Effect<boolean, E, R>
}

class InvalidValues extends Data.TaggedError("InvalidValues") {}

const ended = (sql: SqlClient, id: string) => Effect.as(end(sql, sql.and([sql`id = ${id}`])), "conflict" as Ended)
class RolledBack extends Data.TaggedError("RolledBack") {}

// A dry run under a savepoint that always rolls back, and its value.
const rolledBack = <A, E, R>(sql: SqlClient, dry: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let value: A | undefined
    const run = Effect.flatMap(dry, (found) => {
      value = found
      return Effect.fail(new RolledBack())
    })
    yield* sql.withTransaction(run).pipe(Effect.catchTag("RolledBack", () => Effect.void))
    return value as A
  })

const readRequest = ({ sql }: Database) =>
  Effect.fn("SubagentStore.readRequest")(function* (parentId: string, id: string) {
    const row = yield* rowOf(sql, parentId, id)
    return row === undefined ? undefined : decode(sql, row)
  }, unyielding)

// Rule 45: what GET answers. A standing request's names come from a dry run of its create, which a savepoint undoes.
// Without one, or with no names because its binding no longer holds, the request ends.
const describeRequest = ({ sql }: Database) =>
  Effect.fn("SubagentStore.describeRequest")(
    function* <A, E, R>(
      parentId: string,
      id: string,
      dry: ((request: EnvRequest, sql: SqlClient) => Effect.Effect<A | undefined, E, R>) | undefined,
    ) {
      const found = yield* standing(sql, parentId, id)
      if (typeof found === "string") {
        return found
      }
      const names = dry && (yield* rolledBack(sql, dry(found, sql)))
      return names ?? (yield* ended(sql, id))
    },
    sql.withTransaction,
    unyielding,
  )

// Rule 46 and defect 18: one transaction rechecks the request, stages its values sealed, creates the child with its
// start obligation and any wait, and consumes the request. A refusal rolls back all of it, the staged values included.
// A body that holds no value map is refused once the request stands, and a create the parent no longer declares, or
// one whose binding no longer holds, ends.
const bootRequest = ({ sql, selectRun }: Database, create: CreateChild) =>
  Effect.fn("SubagentStore.bootRequest")(
    function* <E, R>(
      parentId: string,
      id: string,
      values: Readonly<Record<string, string>> | undefined,
      plan:
        | ((request: EnvRequest, staged: ReadonlyMap<string, string>, flowId: string | null) => BootPlan<E, R>)
        | undefined,
    ) {
      const found = yield* standing(sql, parentId, id)
      if (typeof found === "string") {
        return found
      }
      if (values === undefined) {
        return yield* new InvalidValues()
      }
      if (plan === undefined) {
        return yield* ended(sql, id)
      }
      // Fix round 1, F5: a value already staged counts as given, as GET counts it, so the answer is the merged map.
      const answer = { ...Object.fromEntries(found.staged ?? []), ...values }
      yield* sql`UPDATE env_requests SET sealed_values = ${sealRequestValues(sql, id, answer)} WHERE id = ${id}`
      // The transfer reads the values back from the staged envelope, so only what was sealed reaches the child.
      const [staged] = yield* sql<{ sealed_values: string }>`SELECT sealed_values FROM env_requests WHERE id = ${id}`
      const given = staged === undefined ? new Map<string, string>() : openRequestValues(sql, id, staged.sealed_values)
      const { policy, wait, accepts, bound } = plan(found, given, (yield* selectRun(parentId)).flow_id)
      if (!(yield* rolledBack(sql, bound(sql)))) {
        return yield* ended(sql, id)
      }
      const created = yield* create(parentId, policy, external, wait)
      if (!accepts()) {
        return yield* new InvalidValues()
      }
      yield* sql`UPDATE env_requests SET status = 'consumed', ${sql.literal(cleared)} WHERE id = ${id}`
      return created
    },
    sql.withTransaction,
    unyielding,
  )

// Defect 19: the control poll ends every request past its stored deadline, so its values go without a client poll.
const expireRequests = ({ sql }: Database) =>
  Effect.fn("SubagentStore.expireRequests")(function* () {
    yield* end(sql, sql.and([sql`expires_at <= ${yield* nowMicros}`]))
  }, unyielding)

export const makeRequestStore = (db: Database, create: CreateChild) => ({
  readRequest: readRequest(db),
  describeRequest: describeRequest(db),
  bootRequest: bootRequest(db, create),
  expireRequests: expireRequests(db),
})

/** @internal */
export type { InvalidValues }
