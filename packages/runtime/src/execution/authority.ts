import type { NamespaceContext } from "@standardagents/spec"
import { Effect } from "effect"
import { classify } from "#runtime/execution/call-context.ts"
import type { Callback } from "#runtime/execution/callback.ts"
import type { HookCall } from "#runtime/execution/hooks.ts"
import type { FunctionTool, Loaded } from "#runtime/execution/turn.ts"
import { namespaceOf } from "#runtime/registry/definition.ts"
import type { Definition } from "#runtime/registry/definition.ts"
import type { Chain, LinkRun, Thread, WriteOrigin } from "#runtime/store/model.ts"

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
  // Defect 13: that namespace, which code with no definition of its own, an endpoint, also has.
  readonly namespace?: NamespaceContext | undefined
  // Set when the source is itself a relayed handle.
  readonly authority?: Authority | undefined
  // Rule C26: the deadline of the source's callback, its hook call, its tool callback, or its prompt callback.
  readonly deadlineNanos?: bigint | undefined
  // Rule C27: the source's write call.
  readonly writeCall?: WriteCall | undefined
  // Code execution rule 19: callbacks whose lifetime bounds the crossing source's handles.
  readonly callbacks?: readonly (Callback | undefined)[] | undefined
  // Rule C29: the execution the source's code runs in, which the source's link carries.
  readonly run?: LinkRun | undefined
}

// Design note rule C20: the code that holds the handle. Its definition resolves runAgent (rule C21), its tool's uses list
// governs queueTool and invokeTool (rule C15), and its names classify a text row of its own thread (rule C36, R1).
interface HandleWriter {
  readonly threadId: string
  readonly definition: Definition | undefined
  // Defect 13: the namespace the writer's code resolves an effect's name in.
  readonly namespace: NamespaceContext
  // A hook, a handler, or code at rest has no tool.
  readonly tool: Loaded<FunctionTool> | undefined
  readonly names: ReadonlySet<string>
}

// A relayed handle's own link adds no expiry of its own. Its prefix already holds every expiry it has.
const held: WriteOrigin = { kind: "handle", flowId: null, terminated: null, expired: () => false }

// Fix round 1, S7: the names every link of the chain carries for a thread.
const knownNames = (chain: Chain, threadId: string) =>
  new Set(chain.flatMap((link) => (link.threadId === threadId ? [...(link.names ?? [])] : [])))

// Design note section 6a: what the crossings a relayed handle keeps read. The fields are ECMAScript private fields, so
// only a value that cross made type-checks as an Authority, and a spread of one does not (rule C4). It also holds its
// target, so a control bound to it cannot act on another thread (review finding 9).
export class Authority {
  readonly #target: Thread
  // The write origins the handle was reached through, outermost first. The last link names the source thread.
  readonly #chain: Chain
  // The outermost source's live secret set, which only widens (rules C4 and C28).
  readonly #secrets: Set<string>
  // The code that took the outermost handle (rule C20).
  readonly #writer: HandleWriter
  readonly #deadline: bigint | undefined
  // Rule C27: the write call whose depth a message write's hooks run one below.
  readonly #writeCall: WriteCall | undefined
  // Rule C19: the target's termination as cross read it.
  readonly #terminated: number | null
  readonly #callbacks: readonly Callback[]

  private constructor(
    target: Thread,
    chain: Chain,
    secrets: Set<string>,
    writer: HandleWriter,
    facts: {
      readonly deadline: bigint | undefined
      readonly writeCall: WriteCall | undefined
      readonly callbacks: readonly Callback[]
    },
  ) {
    this.#target = target
    this.#chain = chain
    this.#secrets = secrets
    this.#writer = writer
    this.#deadline = facts.deadline
    this.#writeCall = facts.writeCall
    this.#terminated = target.terminated
    this.#callbacks = facts.callbacks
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

  get deadline() {
    return this.#deadline
  }

  get writeCall() {
    return this.#writeCall
  }

  get terminated() {
    return this.#terminated
  }

  get callbacks() {
    return this.#callbacks
  }

  // Rule C4, the one builder. The new chain is the source's chain followed by the source's own link. Rule C39: the
  // authority holds no fact that a call changes, so each call's gate reads the identities its checks classify with.
  static readonly cross = Effect.fnUntraced(function* (source: CrossingSource, target: Thread) {
    const outer = source.authority
    const secrets = outer?.secrets ?? source.secrets
    yield* classify(target, secrets)
    const chain: Chain = outer
      ? [...outer.chain, { threadId: source.threadId, origin: held, names: knownNames(outer.chain, source.threadId) }]
      : [
          ...(source.chain ?? []),
          {
            threadId: source.threadId,
            origin: source.origin,
            names: source.names,
            ...(source.run && { run: source.run }),
          },
        ]
    const writer = outer?.writer ?? {
      threadId: source.threadId,
      definition: source.definition,
      namespace: source.namespace ?? namespaceOf(source.definition),
      tool: source.caller,
      names: source.names,
    }
    // Rules C26 and C27: a handle of a handle keeps the deadline, write call, and callbacks of the code that holds the first,
    // plus any active callbacks on an intermediate crossing source.
    const own = (source.callbacks ?? []).filter((callback): callback is Callback => callback !== undefined)
    const callbacks = outer ? [...new Set([...outer.callbacks, ...own])] : own
    const facts = outer
      ? { deadline: outer.deadline, writeCall: outer.writeCall, callbacks }
      : { deadline: source.deadlineNanos, writeCall: source.writeCall, callbacks }
    return new Authority(target, chain, secrets, writer, facts)
  })
}

export const { cross } = Authority

// Rule C12: an admission's provenance names the chain's last link, the immediate source.
export const sourceOf = (authority: Authority) => authority.chain.at(-1)?.threadId
