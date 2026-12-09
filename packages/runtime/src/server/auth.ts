import type { ThreadUser } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { keyCaller } from "#runtime/store/keys.ts"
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

export type Policy = (caller: ThreadUser, thread: Thread) => boolean

// Rule 9 and decision 2: every key is administrative in M4, so the policy grants every thread. M5's owner model
// changes the policy alone.
export const everyThread: Policy = () => true

export const threadAccess = (policy: Policy, caller: ThreadUser | null, thread: Thread) =>
  caller !== null && policy(caller, thread)
