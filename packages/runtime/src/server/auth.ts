import type { ThreadUser } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { keyCaller } from "#runtime/store/keys.ts"
import type { KeyCaller } from "#runtime/store/keys.ts"
import type { Thread } from "#runtime/store/model.ts"

// Server design note rule 8: the caller comes from the Authorization header alone. A Bearer credential whose digest
// names a live key gives that key's ThreadUser. Anything else, a credential in the URL included, gives null, so an
// invalid credential on a public endpoint is anonymous and is not refused. M4-3b fix round 1, F10: RFC 7235 and RFC 6750
// separate the scheme from its credential with one or more spaces.
export const callerOf = (authorization: string | undefined) => {
  const credential =
    authorization === undefined ? undefined : /^Bearer +(?<token>[^\s]+)$/iu.exec(authorization)?.groups?.token
  return credential === undefined ? Effect.succeed(null) : SqlClient.use((sql) => keyCaller(sql, credential))
}

// Rule 27 (B10): a policy reads the thread's id and owner alone, which an unfinished deletion records.
export type Policy = (caller: KeyCaller, thread: Pick<Thread, "id" | "owner">) => boolean

// Client API design note rule 7 and decision 2: one policy for every thread route, package endpoints' threadAccess, and
// the bootstrap. An admin key reaches every thread, and an owner key the threads whose owner is its ThreadUser id.
export const scoped: Policy = (caller, thread) => caller.scope === "admin" || thread.owner === caller.id

export const threadAccess = (policy: Policy, caller: KeyCaller | null, thread: Pick<Thread, "id" | "owner">) =>
  caller !== null && policy(caller, thread)

// Package code gets the ThreadUser alone. The scope is the runtime's policy input, and the digest names the key.
export const threadUser = (caller: KeyCaller | null): ThreadUser | null => {
  if (caller === null) {
    return null
  }
  const { scope: _, hash: __, ...user } = caller
  return user
}
