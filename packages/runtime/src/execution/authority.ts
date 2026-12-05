import { Data, Effect } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { type EnvScope, loadThreadSecrets, newSecrets, type Secrets } from "#runtime/execution/env.ts"
import type { HookCall } from "#runtime/execution/hooks.ts"
import { declaredSides, handoffEntryEnv, learnSideSecrets } from "#runtime/execution/prepare-sides.ts"
import { type FunctionTool, isDeclaredAgent, type Loaded, lookupAssignedRaw } from "#runtime/execution/turn.ts"
import type { Definition } from "#runtime/registry/definition.ts"
import type { Chain, LinkRun, Thread, WriteOrigin } from "#runtime/store/model.ts"
import { classifiedAt } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

// The write call of the code that holds a handle, whose depth a crossing carries (rule C27).
export type WriteCall = Pick<HookCall, "hook" | "position" | "depth">

// The code that asks for a handle on another thread: a local state, a relayed handle, or a lifecycle call's context.
export interface CrossingSource {
  readonly threadId: string
  // The source's own write origin, without the chain it was reached through.
  readonly origin: WriteOrigin
  // A local state's chain, which a direct run and the target code a crossing runs set.
  readonly chain?: Chain | undefined
  // The source's live secret set, never a copy.
  readonly secrets: Set<string>
  // The names the source's definitions declare secret, which classify a text row of its thread (rule 43).
  readonly names: ReadonlySet<string>
  readonly caller?: Loaded<FunctionTool> | undefined
  // The definition of the source's code, whose namespace resolves a name it gives (rule C21).
  readonly definition?: Definition | undefined
  // Set when the source is itself a relayed handle.
  readonly authority?: Authority | undefined
  // Rule C26: the deadline of the source's callback, its hook call, its tool callback, or its prompt callback.
  readonly deadlineNanos?: bigint | undefined
  // Rule C27: the source's write call.
  readonly writeCall?: WriteCall | undefined
  // Rule C29: the execution the source's code runs in, which the source's link carries.
  readonly run?: LinkRun | undefined
}

// Design note rule C20: the code that holds the handle. Its definition resolves runAgent (rule C21), its tool's uses list
// governs queueTool and invokeTool (rule C15), and its names classify a text row of its own thread (rule C36, R1).
interface HandleWriter {
  readonly threadId: string
  readonly definition: Definition | undefined
  // A hook, a handler, or code at rest has no tool.
  readonly tool: Loaded<FunctionTool> | undefined
  readonly names: ReadonlySet<string>
}

// Rule C18: the target's classification, and the scope an env read through the handle resolves in.
interface Classification {
  readonly secrets: Secrets
  readonly scope: EnvScope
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

const classification = ({ secrets, env }: Effect.Success<ReturnType<typeof classify>>): Classification => ({
  secrets,
  scope: { agent: env, toolEntry: undefined, prompt: undefined },
})

// Fix round 2, T5: a synchronous member whose gate identified an agent whose declarations it could not read without
// waiting. It refuses before any admission or diagnostic, and never falls back to the previous agent's.
export class DeclarationsPending extends Data.TaggedError("DeclarationsPending") {
  readonly code = "declarations_pending"
  override get message() {
    return "Spindle could not read the declarations of the thread's current agent without waiting, so it refused this call. Call it again after an await."
  }
}

// Fix round 2, T6: every declaration known for a thread, the names on each link of the chain for it and, for the target,
// its current agent's.
const knownNames = (chain: Chain, threadId: string, current: ReadonlySet<string> = new Set()) =>
  new Set([...chain.flatMap((link) => (link.threadId === threadId ? [...(link.names ?? [])] : [])), ...current])

// Design note section 6a: what the crossings a relayed handle keeps read. The fields are ECMAScript private fields, so
// only a value that cross made type-checks as an Authority, and a spread of one does not (rule C4). It also holds its
// target, so a control bound to it cannot act on another thread (review finding 9).
export class Authority {
  readonly #target: Thread
  // The write origins the handle was reached through, outermost first. The last link names the source thread.
  readonly #chain: Chain
  // The outermost source's live secret set.
  readonly #secrets: Set<string>
  // The code that took the outermost handle (rule C20).
  readonly #writer: HandleWriter
  // Fix round 1, R1: each thread of the crossing, with the names its own definitions declare secret. K1: the target's
  // entry follows its current agent.
  readonly #names: Map<string, ReadonlySet<string>>
  readonly #deadline: bigint | undefined
  // Rule C27: the write call whose depth a message write's hooks run one below.
  readonly #writeCall: WriteCall | undefined
  // Rule C19: the target's termination as cross read it.
  readonly #terminated: number | null
  // Rule C32: the target's classification and the agent it was made for.
  #classified: { readonly agentId: string; readonly value: Classification }
  // Fix round 2, T5: the agent the last gate identified. It leads the classification only while that one loads.
  #identified: string

  private constructor(
    target: Thread,
    chain: Chain,
    secrets: Set<string>,
    writer: HandleWriter,
    names: Map<string, ReadonlySet<string>>,
    facts: { readonly deadline: bigint | undefined; readonly writeCall: WriteCall | undefined },
    classified: Classification,
  ) {
    this.#target = target
    this.#chain = chain
    this.#secrets = secrets
    this.#writer = writer
    this.#names = names
    this.#deadline = facts.deadline
    this.#writeCall = facts.writeCall
    this.#terminated = target.terminated
    this.#classified = { agentId: target.agentId, value: classified }
    this.#identified = target.agentId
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

  get writer() {
    return this.#writer
  }

  get names(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.#names
  }

  get deadline() {
    return this.#deadline
  }

  get writeCall() {
    return this.#writeCall
  }

  get terminated() {
    return this.#terminated
  }

  get identified() {
    return this.#identified
  }

  // Fix round 2, T5: whether the classification is the identified agent's, which a synchronous member requires.
  get current() {
    return this.#identified === this.#classified.agentId
  }

  // Rules C18 and C32, and K1: the classification of the target's current agent. A call that finds the agent changed
  // classifies the target again, which widens the live set and gives every later check of the crossing the new agent's
  // declared names. A caller that just read the agent passes it, so an unchanged agent costs no read.
  follow(agentId?: string) {
    return Effect.gen({ self: this }, function* () {
      if (agentId !== undefined) this.#identified = agentId
      if (agentId === this.#classified.agentId) return this.#classified.value
      const current = yield* (yield* ThreadStore).getThread(this.#target.id)
      this.#identified = current.agentId
      if (current.agentId === this.#classified.agentId) return this.#classified.value
      const value = classification(yield* classify(current, this.#secrets))
      this.#classified = { agentId: current.agentId, value }
      this.#names.set(this.#target.id, knownNames(this.#chain, this.#target.id, value.secrets.names))
      return value
    })
  }

  // Rule C4, the one builder. The new chain is the source's chain followed by the source's own link.
  static readonly cross = Effect.fnUntraced(function* (source: CrossingSource, target: Thread) {
    const outer = source.authority
    const secrets = outer?.secrets ?? source.secrets
    const classified = yield* classify(target, secrets)
    const chain: Chain = outer
      ? [...outer.chain, { threadId: source.threadId, origin: held, names: outer.names.get(source.threadId) }]
      : [
          ...(source.chain ?? []),
          {
            threadId: source.threadId,
            origin: source.origin,
            names: source.names,
            ...(source.run && { run: source.run }),
          },
        ]
    // Fix round 1, S7: the names travel with the chain, so a new writer keeps those of every earlier link.
    const names = new Map<string, ReadonlySet<string>>()
    for (const { threadId } of chain) names.set(threadId, knownNames(chain, threadId))
    names.set(target.id, knownNames(chain, target.id, classified.secrets.names))
    const writer = outer?.writer ?? {
      threadId: source.threadId,
      definition: source.definition,
      tool: source.caller,
      names: source.names,
    }
    // Rules C26 and C27: a handle of a handle keeps the deadline and the write call of the code that holds the first.
    const facts = outer
      ? { deadline: outer.deadline, writeCall: outer.writeCall }
      : { deadline: source.deadlineNanos, writeCall: source.writeCall }
    return new Authority(target, chain, secrets, writer, names, facts, classification(classified))
  })
}

export const cross = Authority.cross

export const chainExpired = (chain: Chain) =>
  someIndex(chain, (link) => link.origin.kind === "handle" && link.origin.expired())

// Rule C36: the full set of a crossing, the live set joined with what every thread of it classifies in the caller's
// transaction. Its threads are every link of the chain, the writer's among them, and the target. R1: each thread's text
// rows are classified by its own declared names. A link whose names no crossing learned classifies by type alone.
const fullSet = (authority: Authority) => {
  const threads = [...new Set([...authority.chain.map((link) => link.threadId), authority.target.id])]
  const none: ReadonlySet<string> = new Set()
  const known = (threadId: string) => ({ values: authority.secrets, names: authority.names.get(threadId) ?? none })
  return (sql: SqlClient) =>
    Effect.map(
      Effect.forEach(threads, (threadId) => classifiedAt(sql, threadId, known(threadId)), { concurrency: 1 }),
      (sets) => new Set(sets.flatMap((set) => [...set])),
    )
}

// Rule C7: the origin the store fences a relayed write on. A relayed handle acts as an external caller (rule 28), so its
// flow is null. Rule C19: it carries the termination snapshot that cross read. Every write through it checks its data
// with the full set (rule C36).
export const originOf = (authority: Authority): WriteOrigin => ({
  kind: "handle",
  flowId: null,
  terminated: authority.terminated,
  expired: () => chainExpired(authority.chain),
  chain: authority.chain,
  fullSet: fullSet(authority),
})

// Rule C12: an admission's provenance names the chain's last link, the immediate source.
export const sourceOf = (authority: Authority) => authority.chain.at(-1)?.threadId
