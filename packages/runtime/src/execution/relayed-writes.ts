import { Effect, Predicate, Result } from "effect"
import { notJson } from "#runtime/execution/admission.ts"
import type { Authority } from "#runtime/execution/authority.ts"
import { originOf, synchronously } from "#runtime/execution/call-context.ts"
import { holdsSecret } from "#runtime/execution/redact.ts"
import { agentDeclares } from "#runtime/execution/relationships.ts"
import type { RelayedControl } from "#runtime/execution/thread-state.ts"
import { queueTarget } from "#runtime/execution/tools.ts"
import { assignedAgent, lookup, SetupError } from "#runtime/execution/turn.ts"
import { toPlain } from "#runtime/store/json.ts"
import { InvalidArguments, SecretInValue } from "#runtime/store/model.ts"
import type { ValueNotJson } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Design note section 6a: the writes through a relayed handle that run no code of the target. Each takes its data in the
// call (rule C36), and its store checks that data with the full set at commit, through the origin that originOf makes.

// Rules C17 and C36 and review finding 2: the value is taken into inert data in the call, before the gate, so a caller
// that changes its object afterward changes nothing that is checked or stored. The key and every string and key of the
// data are checked with the live set now, and the store checks them again with the full set at commit. A value with a
// secret is refused, not redacted, because code reads it back as data. Null and undefined delete the key.
export const relayedValue = (key: string, value: unknown, secrets: ReadonlySet<string>) => {
  const plain = value == null ? Result.succeed(null) : toPlain(value)
  return Effect.suspend((): Effect.Effect<unknown, SecretInValue | ValueNotJson> => {
    if (holdsSecret(secrets, Result.isSuccess(plain) ? plain.success : undefined, key)) {
      return Effect.fail(new SecretInValue())
    }
    if (Result.isFailure(plain)) {
      return Effect.fail(notJson(`the value of key ${JSON.stringify(key)}`, plain.failure, secrets))
    }
    return Effect.succeed(plain.success)
  })
}

// Rule C21: the name resolves in the writer's namespace, for a tool, a hook, or a handler alike, and the target admits
// the qualified name with wake. The target's stored agent does not change.
export const relayedAgent = (authority: Authority, relayed: RelayedControl, name: string) =>
  Effect.gen(function* relayedAgent() {
    const agent = yield* lookup("agent", name, authority.writer.definition)
    if (!agent) {
      return yield* new SetupError({ message: `No agent named ${name} is defined` })
    }
    yield* relayed.runAgent(agent.qualifiedName)
  })

// Rules C15 and C36: a relayed queueTool's name is an identifier, refused with the full set before it selects a tool, and
// K3: before any diagnostic formats it. It resolves in the target's current agent, because the queued tool runs there,
// and the writer's tool's uses list limits it. Rule C41: it cannot wait, so it refuses first while its declarations are
// pending.
export const relayedQueueTool = (authority: Authority, relayed: RelayedControl, toolName: string, args: unknown) =>
  synchronously(authority, queueAdmission(authority, relayed, toolName, args))

const queueAdmission = (authority: Authority, relayed: RelayedControl, toolName: string, args: unknown) =>
  Effect.gen(function* queueAdmission() {
    yield* (yield* RunStore).refuseHeld(originOf(authority), toolName)
    if (!Predicate.isObject(args)) {
      return yield* new InvalidArguments({ message: `queueTool(${toolName}) takes an object of arguments` })
    }
    const { agentId } = yield* (yield* ThreadStore).getThread(authority.target.id)
    const agent = yield* assignedAgent(agentId)
    const declares = yield* agentDeclares(agentId)
    const target = yield* queueTarget(authority.writer.tool, agent, toolName, authority.target.id, undefined, declares)
    return yield* relayed.queueTool(target, args, toolName)
  })
