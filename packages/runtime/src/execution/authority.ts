import { Effect } from "effect"
import { loadThreadSecrets, newSecrets } from "#runtime/execution/env.ts"
import { declaredSides, handoffEntryEnv, learnSideSecrets } from "#runtime/execution/prepare-sides.ts"
import { type FunctionTool, isDeclaredAgent, type Loaded, lookupAssignedRaw } from "#runtime/execution/turn.ts"
import type { Chain, Thread, WriteOrigin } from "#runtime/store/model.ts"
import { someIndex } from "#runtime/untrusted.ts"

// The code that asks for a handle on another thread: a local state, a relayed handle, or a lifecycle call's context.
export interface CrossingSource {
  readonly threadId: string
  // The source's own write origin, without the chain it was reached through.
  readonly origin: WriteOrigin
  // A local state's chain, which only a direct run at rest sets.
  readonly chain?: Chain | undefined
  // The source's live secret set, never a copy.
  readonly secrets: Set<string>
  // The names the source's definitions declare secret, which classify a text row of its thread (rule 43).
  readonly names: ReadonlySet<string>
  readonly caller?: Loaded<FunctionTool> | undefined
  // Set when the source is itself a relayed handle.
  readonly authority?: Authority | undefined
}

// A relayed handle's own link adds no expiry of its own. Its prefix already holds every expiry it has.
const held: WriteOrigin = { kind: "handle", flowId: null, terminated: null, expired: () => false }

// Design note rule C4: the target's thread values and the values and secret names its sides declare join the source's
// set, so redaction through the handle only widens. Review findings 3 and 5: it reads the definitions as loaded and
// prepares no side, so it converts no schema, and a tool or a model that no longer resolves drops no declaration. Every
// source's set already holds the registry's secrets, which its own setup learned. It also returns the agent's env, the
// scope an env read through the handle resolves in.
export const classify = Effect.fnUntraced(function* (target: Thread, values: Set<string>) {
  const secrets = yield* loadThreadSecrets(target.id, newSecrets(values))
  const agent = yield* lookupAssignedRaw("agent", target.agentId)
  if (agent === undefined || !isDeclaredAgent(agent)) return { secrets, env: undefined }
  const entryEnv = yield* Effect.orElseSucceed(handoffEntryEnv(target, target.agentId), () => undefined)
  yield* Effect.ignore(learnSideSecrets(yield* declaredSides(agent, entryEnv), secrets, agent, entryEnv))
  // A row stored as text that a side declares secret is learned again with the declared names.
  return { secrets: yield* loadThreadSecrets(target.id, secrets), env: agent.value.env }
})

// Design note section 6a: what the crossings a relayed handle keeps read. The fields are ECMAScript private fields, so
// only a value that cross made type-checks as an Authority, and a spread of one does not (rule C4). It also holds its
// target, so a control bound to it cannot act on another thread (review finding 9).
export class Authority {
  readonly #target: Thread
  // The write origins the handle was reached through, outermost first. The last link names the source thread.
  readonly #chain: Chain
  // The outermost source's live secret set.
  readonly #secrets: Set<string>
  // The names the outermost source's definitions declare secret.
  readonly #names: ReadonlySet<string>
  // The tool whose state took the outermost handle. Only queueTool reads it (rule C15).
  readonly #caller: Loaded<FunctionTool> | undefined

  private constructor(
    target: Thread,
    chain: Chain,
    secrets: Set<string>,
    names: ReadonlySet<string>,
    caller: Loaded<FunctionTool> | undefined,
  ) {
    this.#target = target
    this.#chain = chain
    this.#secrets = secrets
    this.#names = names
    this.#caller = caller
  }

  get target() {
    return this.#target
  }

  get chain() {
    return this.#chain
  }

  get secrets() {
    return this.#secrets
  }

  get names() {
    return this.#names
  }

  get caller() {
    return this.#caller
  }

  // Rule C4, the one builder. The new chain is the source's chain followed by the source's own link.
  static readonly cross = Effect.fnUntraced(function* (source: CrossingSource, target: Thread) {
    const outer = source.authority
    const secrets = outer?.secrets ?? source.secrets
    yield* classify(target, secrets)
    const chain: Chain = outer
      ? [...outer.chain, { threadId: source.threadId, origin: held }]
      : [...(source.chain ?? []), { threadId: source.threadId, origin: source.origin }]
    return new Authority(target, chain, secrets, outer?.names ?? source.names, outer ? outer.caller : source.caller)
  })
}

export const cross = Authority.cross

export const chainExpired = (chain: Chain) =>
  someIndex(chain, (link) => link.origin.kind === "handle" && link.origin.expired())

// Rule C7: the origin the store fences a relayed write on. A relayed handle acts as an external caller (rule 28), so its
// flow and its termination snapshot are null.
export const originOf = (authority: Authority): WriteOrigin => ({
  kind: "handle",
  flowId: null,
  terminated: null,
  expired: () => chainExpired(authority.chain),
  chain: authority.chain,
})

// Rule C12: an admission's provenance names the chain's last link, the immediate source.
export const sourceOf = (authority: Authority) => authority.chain.at(-1)?.threadId
