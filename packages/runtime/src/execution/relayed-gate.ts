import type { RuntimeStreams, SkillsNamespace, ThreadState } from "@standardagents/spec"
import { Predicate } from "effect"
import type { Effect } from "effect"
import type { Authority } from "#runtime/execution/authority.ts"
import { freshly } from "#runtime/execution/call-context.ts"
import { untilAborted } from "#runtime/execution/decide.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { HandleExpired } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { describeCause } from "#runtime/untrusted.ts"

// Rule C36: these take their arguments into inert data in the call, after the chain check this process knows and before
// the store gate, which the call then passes in its own run (rule C14). Rule C13 is retired: every member is offered.
const takingMethods = [
  "queueMessage",
  "setValue",
  "setEnv",
  "writeFile",
  "mkdirFile",
  "unlinkFile",
  "rmdirFile",
  "moveFile",
  "renameFile",
  "deleteMessage",
  "runAgent",
  "notifyParent",
  "setStatus",
  "injectMessage",
  "updateMessage",
  "invokeTool",
  // M4-5 fix round 2, F7: decide takes its options at the call and passes the gate in its own run.
  "decide",
  // M4-4 fix round 1, F5: scheduleEffect takes its arguments at the call, so the row holds them as they were then.
  "scheduleEffect",
] as const satisfies readonly (keyof ThreadState)[]
const taking: ReadonlySet<string> = new Set(takingMethods)
type ThreadStateMethodKey = {
  [K in keyof ThreadState]-?: NonNullable<ThreadState[K]> extends (...args: never[]) => unknown ? K : never
}[keyof ThreadState]
type UngatedMethod = (typeof takingMethods)[number] | "stopSession"
type GatedMethod = Exclude<ThreadStateMethodKey, UngatedMethod>
type SyncGatedMethod = {
  [K in GatedMethod]: NonNullable<ThreadState[K]> extends (...args: never[]) => Promise<unknown> ? never : K
}[GatedMethod]
type AsyncGatedMethod = Exclude<GatedMethod, SyncGatedMethod>

// Exhaustive compile-time table: every spec method on ThreadState must be classified as ungated, sync, or async,
// and sync/async classification is checked against whether the method returns a Promise.
const gateKind: Readonly<Record<SyncGatedMethod, "sync">> & Readonly<Record<AsyncGatedMethod, "async">> = {
  queueTool: "sync",
  emit: "sync",
  getAgentNames: "sync",
  getModelNames: "sync",
  getPromptNames: "sync",
  runCode: "sync",
  getMessages: "async",
  getMessage: "async",
  loadPrompt: "async",
  loadAgent: "async",
  loadModel: "async",
  getChildThread: "async",
  getParentThread: "async",
  env: "async",
  instanceEnv: "async",
  envType: "async",
  getScheduledEffects: "async",
  removeScheduledEffect: "async",
  terminate: "async",
  getValue: "async",
  getUserValue: "async",
  setUserValue: "async",
  listUserValues: "async",
  user: "async",
  readFile: "async",
  readFileStream: "async",
  statFile: "async",
  readdirFile: "async",
  getFileStats: "async",
  grepFiles: "async",
  findFiles: "async",
  getFileThumbnail: "async",
  status: "async",
}

const ungated: ReadonlySet<string> = new Set(["stopSession"])

export interface StoreGate {
  readonly check: () => void
  readonly gateNow: () => unknown
  readonly awaitGate: () => Promise<unknown>
  readonly origin: WriteOrigin
  readonly runPromise: (effect: Effect.Effect<void, unknown, Registry | Stores>) => Promise<void>
  readonly authority: Authority | undefined
}

// Fails with SecretInValue when the data would show a value classified on any thread of the crossing.
const screen = ({ origin, runPromise, authority }: StoreGate, ...data: readonly unknown[]) => {
  const refusal = RunStore.use((store) => store.refuseHeld(origin, ...data))
  return runPromise(authority ? freshly(authority, refusal) : refusal)
}

// Fix round 2, R5: what a member tells its caller is checked like what it stores. An error's text and fields reach the
// caller only after they are checked against the full set, a failure taken at the call included, so one that would show
// a value classified on any thread of the crossing is refused with SecretInValue.
const told = (gate: StoreGate) => async (call: () => unknown) => {
  try {
    return await call()
  } catch (error) {
    // M3b-7: HandleExpired's text is the runtime's own and carries no data, so a value classified as part of it
    // cannot turn the expiry into SecretInValue.
    if (error instanceof HandleExpired) {
      throw error
    }
    await screen(gate, describeCause(error), Predicate.isObject(error) ? { ...error } : undefined)
    throw error
  }
}

// M7-4a fix round 1, finding 1: what a relayed handle's runtime stream passes a host's reason through before its caller
// sees it in closed. It fails when the text would show a value classified on the crossing.
export const screenText = (gate: StoreGate) => (text: string) => screen(gate, text)

// M7-4a fix round 1, finding 1: a member that answers a failure as a result, such as runtimeStreams.open, tells its
// diagnostic as a rejection's text is told. A successful result's payload, such as a stream, is not read.
const toldResult = (gate: StoreGate) => {
  const reply = told(gate)
  return async (call: () => unknown) => {
    const result = await reply(call)
    if (Predicate.isObject(result) && result["ok"] === false) {
      await screen(gate, describeCause(result["error"]))
    }
    return result
  }
}

const signalOf = (options: unknown) => {
  const signal = Predicate.isObject(options) ? Reflect.get(options, "signal") : undefined
  return signal instanceof AbortSignal ? signal : undefined
}

type Kind = "taking" | "sync" | "async" | "result"

// M7 design note rule 18: the skills namespace is a member object, so its methods are gated by name here. Each takes its
// arguments at the call and passes the gate in its own bridge.read or bridge.run, as a taking method does.
const skillGate: Readonly<Record<keyof SkillsNamespace, "taking">> = {
  list: "taking",
  get: "taking",
  readFile: "taking",
  install: "taking",
  setEnabled: "taking",
  remove: "taking",
}

// M7 design note rule 23: a relayed handle's runtimeStreams, present only with an execution host, passes the gate before
// it reads its request, as an async member does, and its failed result is screened.
const streamGate: Readonly<Record<keyof RuntimeStreams, "result">> = {
  open: "result",
}

const gatedMethod = (gate: StoreGate, key: string, kind: Kind, invoke: (...args: readonly unknown[]) => unknown) => {
  const reply = kind === "result" ? toldResult(gate) : told(gate)
  if (kind === "sync") {
    return (...args: readonly unknown[]) => {
      gate.gateNow()
      return invoke(...args)
    }
  }
  if (kind === "async" || kind === "result") {
    return async (...args: readonly unknown[]) => {
      await gate.awaitGate()
      return reply(() => invoke(...args))
    }
  }
  return async (...args: readonly unknown[]) => {
    gate.check()
    if (key === "invokeTool") {
      return invoke(...args)
    }
    // Final check, F6: the caller's signal ends a relayed decide while its error is screened too.
    return key === "decide"
      ? untilAborted(
          reply(() => invoke(...args)),
          signalOf(args[0]),
        )
      : reply(() => invoke(...args))
  }
}

// Rule C14 and review finding 6: every allowed method of a relayed handle checks its chain before it reads any argument,
// so no getter of an argument runs for a handle whose chain has ended. A taking method checks the chain this process
// knows, takes its arguments, and then passes the gate (rule C36). Every other method passes the gate first. Recheck
// regression 1: a method that returns a Promise awaits the gate, so it waits for a connection another transaction holds.
// Any future extension method not listed in ungated, taking, or gateKind is gated as async by default. Rule C41: only
// queueTool stores crossed data among the synchronous members, so only it reads declarations (relayedQueueTool).
// Rule C43: invokeTool's receipt screens its own rejections.
export const gateFirst = (handle: ThreadState, gate: StoreGate) => {
  for (const key of Object.keys(handle)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(handle, key)
    const method: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined
    if (typeof method !== "function" || ungated.has(key)) {
      continue
    }
    const isSync = Object.hasOwn(gateKind, key) && gateKind[key as GatedMethod] === "sync"
    let kind: Kind = isSync ? "sync" : "async"
    if (taking.has(key)) {
      kind = "taking"
    }
    // Handle methods are closures over state/bridge that do not read `this`, so direct invocation avoids Reflect.apply.
    const value = gatedMethod(gate, key, kind, method as (...args: readonly unknown[]) => unknown)
    Reflect.defineProperty(handle, key, { ...descriptor, value })
  }
  const { skills } = handle
  for (const key of Object.keys(skillGate) as (keyof SkillsNamespace)[]) {
    const method = skills[key] as (...args: readonly unknown[]) => unknown
    Reflect.set(skills, key, gatedMethod(gate, `skills.${key}`, skillGate[key], method))
  }
  const { runtimeStreams } = handle
  if (runtimeStreams) {
    for (const key of Object.keys(streamGate) as (keyof RuntimeStreams)[]) {
      const method = runtimeStreams[key] as (...args: readonly unknown[]) => unknown
      Reflect.set(runtimeStreams, key, gatedMethod(gate, `runtimeStreams.${key}`, streamGate[key], method))
    }
  }
}
