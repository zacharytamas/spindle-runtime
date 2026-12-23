import { Context, Data, Duration, Effect } from "effect"
import { nowMicros, unyielding } from "#runtime/store/database.ts"
import type { Database } from "#runtime/store/database.ts"
import { stored } from "#runtime/store/schema.ts"
import { openRound, sealRound } from "#runtime/store/sealed.ts"
import type { RoundPart } from "#runtime/store/sealed.ts"

export interface Conversation {
  readonly store: string
  readonly digest: string
  readonly agent: string
}

export interface QuestionBinding {
  readonly stopTool: string
  readonly stopToolResponseProperty: string
}

export interface Owner {
  readonly worker: string
  readonly pid: number
  // When that process started, or null when the platform cannot tell.
  readonly started: string | null
}

export interface Asked {
  readonly id: string
  readonly questionIds: readonly string[]
}

interface Placed extends Asked {
  readonly root: string
  readonly binding: QuestionBinding
  readonly session: string
  readonly due: "a" | "b"
  readonly revision: number
}

export type Round =
  | (Placed & { readonly state: "waiting"; readonly expiresAt: number })
  | (Placed & {
      readonly state: "accepted"
      readonly owner: Owner
      readonly answers: string
      readonly expiresAt: number | null
    })
  | (Placed & {
      readonly state: "published"
      readonly owner: Owner
      readonly answers: string
      readonly response: string
      readonly expiresAt: number
    })

const REFUSALS = {
  binding: "The conversation's binding is missing or mismatched, or its root is being deleted.",
  unknown: "The conversation has no such round.",
  expired: "The round expired.",
  conflict: "The round or its root is not in the state this operation needs.",
} as const

export class RoundRefused extends Data.TaggedError("RoundRefused")<{ readonly reason: keyof typeof REFUSALS }> {
  override get message() {
    return REFUSALS[this.reason]
  }
}

const refused = (reason: keyof typeof REFUSALS) => new RoundRefused({ reason })

interface Columns {
  readonly id: string
  readonly session: string
  readonly due: "a" | "b"
  readonly revision: number
  readonly questions: string
}

interface Admitted {
  readonly answers: string
  readonly owner_worker: string
  readonly owner_pid: number
  readonly owner_started: string | null
}

type RoundRow = Columns &
  (
    | { readonly state: "waiting"; readonly expires_at: number }
    | (Admitted & { readonly state: "accepted"; readonly expires_at: number | null })
    | (Admitted & { readonly state: "published"; readonly expires_at: number; readonly response: string })
  )

interface BindingRow {
  readonly root: string
  readonly question_binding: string
}

export const makeInvocationRounds =
  ({ sql }: Database) =>
  ({ store, digest, agent }: Conversation) => {
    const findBinding = sql<BindingRow>`SELECT c.root_id AS root, c.question_binding
      FROM invocation_conversation c JOIN threads r ON r.id = c.root_id
      WHERE c.id = 1 AND c.store = ${store} AND c.digest = ${digest} AND r.parent_id IS NULL AND r.deleting_at IS NULL
        AND r.purged_at IS NULL`
    const seal = (part: RoundPart, root: string, round: string, value: string) =>
      sealRound(sql, part, [store, root, round], value)
    const open = (part: RoundPart, root: string, round: string, envelope: string) =>
      openRound(sql, part, [store, root, round], envelope)
    const insertWaiting = (root: string, { id, questionIds }: Asked, expiresAt: number) =>
      Effect.flatMap(
        sql`INSERT INTO invocation_rounds (id, root_id, session, due, revision, questions, state, expires_at)
          SELECT ${id}, id, session_id, session_due, revision,
            ${seal("questions", root, id, JSON.stringify(questionIds))}, 'waiting', ${expiresAt}
          FROM threads WHERE id = ${root} AND terminated_at IS NULL AND run_state = 'idle'
            AND session_id IS NOT NULL AND session_due IS NOT NULL
          ON CONFLICT DO NOTHING RETURNING id`,
        (rows) => (rows.length === 0 ? Effect.fail(refused("conflict")) : Effect.void),
      )
    const roundOf = (root: string, binding: QuestionBinding, row: RoundRow): Round => {
      const placed = {
        root,
        binding,
        id: row.id,
        session: row.session,
        due: row.due,
        revision: row.revision,
        questionIds: JSON.parse(open("questions", root, row.id, row.questions)),
      }
      if (row.state === "waiting") {
        return { ...placed, state: row.state, expiresAt: row.expires_at }
      }
      const owner = { worker: row.owner_worker, pid: row.owner_pid, started: row.owner_started }
      const answers = open("answers", root, row.id, row.answers)
      return row.state === "accepted"
        ? { ...placed, state: row.state, owner, answers, expiresAt: row.expires_at }
        : {
            ...placed,
            state: row.state,
            owner,
            answers,
            response: open("response", root, row.id, row.response),
            expiresAt: row.expires_at,
          }
    }
    return {
      matchesStore: Effect.map(
        sql<Pick<Conversation, "store" | "digest">>`SELECT store, digest FROM invocation_conversation WHERE id = 1`,
        ([bound]) => bound === undefined || (bound.store === store && bound.digest === digest),
      ),
      start: Effect.fn("InvocationRounds.start")(
        function* (
          root: string,
          { stopTool, stopToolResponseProperty }: QuestionBinding,
          first: Asked,
          ttl: Duration.Duration,
        ) {
          const rows = yield* sql`INSERT INTO invocation_conversation
              (id, store, digest, root_id, question_binding)
            SELECT 1, ${store}, ${digest}, id, ${JSON.stringify({ stopTool, stopToolResponseProperty })} FROM threads
            WHERE id = ${root} AND parent_id IS NULL AND deleting_at IS NULL AND purged_at IS NULL
            ON CONFLICT DO NOTHING RETURNING id`
          if (rows.length === 0) {
            return yield* refused("binding")
          }
          yield* insertWaiting(root, first, (yield* nowMicros) + Duration.toMicros(ttl))
        },
        sql.withTransaction,
        unyielding,
      ),
      get: Effect.fn("InvocationRounds.get")(function* (id: string) {
        const [row] = yield* sql<BindingRow & (RoundRow | { readonly id: null })>`
          SELECT b.root, b.question_binding, o.id, o.session, o.due,
            o.revision, o.questions, o.state, o.expires_at, o.answers, o.owner_worker, o.owner_pid, o.owner_started, o.response
          FROM (${findBinding}) b LEFT JOIN invocation_rounds o ON o.id = ${id} AND o.root_id = b.root`
        if (row === undefined) {
          return yield* refused("binding")
        }
        if (row.id === null) {
          return yield* refused("unknown")
        }
        if (row.expires_at !== null && row.expires_at <= (yield* nowMicros)) {
          return yield* refused("expired")
        }
        return roundOf(row.root, JSON.parse(row.question_binding), row)
      }, unyielding),
      accept: Effect.fn("InvocationRounds.accept")(
        function* (id: string, answers: string, owner: Owner) {
          const [row] = yield* findBinding
          if (row === undefined) {
            return false
          }
          const rows = yield* sql`UPDATE invocation_rounds SET state = 'accepted', expires_at = NULL,
              answers = ${seal("answers", row.root, id, answers)}, owner_worker = ${owner.worker},
              owner_pid = ${owner.pid}, owner_started = ${owner.started}
            WHERE id = ${id} AND root_id = ${row.root} AND state = 'waiting' AND expires_at > ${yield* nowMicros}
              AND EXISTS (SELECT 1 FROM threads r WHERE r.id = invocation_rounds.root_id
                AND r.agent_id = ${stored(agent)} AND r.terminated_at IS NULL AND r.run_state = 'idle'
                AND r.session_id = invocation_rounds.session AND r.session_due = invocation_rounds.due
                AND r.revision = invocation_rounds.revision)
            RETURNING id`
          return rows.length > 0
        },
        sql.withTransaction,
        unyielding,
      ),
      markLost: Effect.fn("InvocationRounds.markLost")(
        function* (id: string, owner: Owner, ttl: Duration.Duration) {
          const [row] = yield* findBinding
          if (row === undefined) {
            return yield* refused("binding")
          }
          yield* sql`UPDATE invocation_rounds SET expires_at = ${(yield* nowMicros) + Duration.toMicros(ttl)}
            WHERE id = ${id} AND root_id = ${row.root} AND state = 'accepted' AND expires_at IS NULL
              AND owner_worker = ${owner.worker} AND owner_pid = ${owner.pid}`
        },
        sql.withTransaction,
        unyielding,
      ),
      publish: Effect.fn("InvocationRounds.publish")(
        function* (
          id: string,
          published: {
            readonly owner: Owner
            readonly response: string
            readonly ttl: Duration.Duration
            readonly next?: Asked
          },
        ) {
          const [row] = yield* findBinding
          if (row === undefined) {
            return yield* refused("binding")
          }
          const { root } = row
          const expiresAt = (yield* nowMicros) + Duration.toMicros(published.ttl)
          const rows = yield* sql`UPDATE invocation_rounds SET state = 'published', expires_at = ${expiresAt},
              response = ${seal("response", root, id, published.response)}
            WHERE id = ${id} AND root_id = ${root} AND state = 'accepted' AND expires_at IS NULL
              AND owner_worker = ${published.owner.worker} AND owner_pid = ${published.owner.pid}
            RETURNING id`
          if (rows.length === 0) {
            return yield* refused("conflict")
          }
          if (published.next !== undefined) {
            yield* insertWaiting(root, published.next, expiresAt)
          }
        },
        sql.withTransaction,
        unyielding,
      ),
    }
  }

export class InvocationRounds extends Context.Service<InvocationRounds, ReturnType<typeof makeInvocationRounds>>()(
  "spindle/InvocationRounds",
) {}
