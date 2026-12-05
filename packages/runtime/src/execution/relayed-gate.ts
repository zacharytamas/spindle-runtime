import type { ThreadState } from "@standardagents/spec"
import { Data, type Effect, Predicate } from "effect"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

// Design note rule C13: the one error of the methods that M3b-6b opens on a handle to another thread.
class RelayedHandleUnsupported extends Data.TaggedError("RelayedHandleUnsupported")<{
  readonly method: string
}> {
  readonly code = "relayed_handle_unsupported"
  override get message() {
    return `ThreadState.${this.method} is not available on a handle to another thread in this version of Spindle.`
  }
}

const refuse =
  <K extends keyof ThreadState>(method: K) =>
  () =>
    Promise.reject(new RelayedHandleUnsupported({ method }))

// Rule C1: each of these runs code of the target inside the caller's call, which M3b-6b builds.
// Rule C13: the refusal comes before the arguments and the chain check, and registers nothing.
export const refusedMethods = () =>
  ({
    invokeTool: refuse("invokeTool"),
    injectMessage: refuse("injectMessage"),
    updateMessage: refuse("updateMessage"),
  }) satisfies Partial<ThreadState>

type RefusedMethod = keyof ReturnType<typeof refusedMethods>
// Rule C36: these take their arguments into inert data in the call, after the chain check this process knows and before
// the store gate, which the call then passes in its own run (rule C14).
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
] as const satisfies ReadonlyArray<keyof ThreadState>
const taking: ReadonlySet<string> = new Set(takingMethods)
type ThreadStateMethodKey = {
  [K in keyof ThreadState]-?: NonNullable<ThreadState[K]> extends (...args: never[]) => unknown ? K : never
}[keyof ThreadState]
type UngatedMethod = RefusedMethod | (typeof takingMethods)[number] | "stopSession"
type GatedMethod = Exclude<ThreadStateMethodKey, UngatedMethod>
type SyncGatedMethod = {
  [K in GatedMethod]: NonNullable<ThreadState[K]> extends (...args: never[]) => Promise<unknown> ? never : K
}[GatedMethod]
type AsyncGatedMethod = Exclude<GatedMethod, SyncGatedMethod>

// Exhaustive compile-time table: every spec method on ThreadState must be classified as ungated, sync, or async,
// and sync/async classification is checked against whether the method returns a Promise.
const gateKind: { readonly [K in SyncGatedMethod]: "sync" } & { readonly [K in AsyncGatedMethod]: "async" } = {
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
  scheduleEffect: "async",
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
  decide: "async",
}

const ungated: ReadonlySet<string> = new Set([...Object.keys(refusedMethods()), "stopSession"])

export interface StoreGate {
  readonly check: () => void
  readonly gateNow: () => unknown
  readonly awaitGate: () => Promise<unknown>
  readonly origin: WriteOrigin
  readonly runPromise: (effect: Effect.Effect<void, unknown, RunStore>) => Promise<void>
}

// Fix round 2, R5: what a member tells its caller is checked like what it stores. An error's text and fields reach the
// caller only after they are checked against the full set, a failure taken at the call included, so one that would show
// a value classified on any thread of the crossing is refused with SecretInValue.
const told =
  ({ origin, runPromise }: StoreGate) =>
  async (call: () => unknown) => {
    try {
      return await call()
    } catch (error) {
      const fields = Predicate.isObject(error) ? { ...error } : undefined
      await runPromise(RunStore.use((store) => store.refuseHeld(origin, describeCause(error), fields)))
      throw error
    }
  }

// Rule C14 and review finding 6: every allowed method of a relayed handle checks its chain before it reads any argument,
// so no getter of an argument runs for a handle whose chain has ended. A taking method checks the chain this process
// knows, takes its arguments, and then passes the gate (rule C36). Every other method passes the gate first. Recheck
// regression 1: a method that returns a Promise awaits the gate, so it waits for a connection another transaction holds.
// Any future extension method not listed in ungated, taking, or gateKind is gated as async by default.
export const gateFirst = (handle: ThreadState, gate: StoreGate) => {
  const { check, gateNow, awaitGate } = gate
  const reply = told(gate)
  for (const key of Object.keys(handle)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(handle, key)
    const method: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined
    if (typeof method !== "function" || ungated.has(key)) continue
    // Handle methods are closures over state/bridge that do not read `this`, so direct invocation avoids Reflect.apply.
    const invoke = method as (...args: ReadonlyArray<unknown>) => unknown
    const isSync = Object.hasOwn(gateKind, key) && gateKind[key as GatedMethod] === "sync"
    const value = taking.has(key)
      ? async (...args: ReadonlyArray<unknown>) => {
          check()
          return reply(() => invoke(...args))
        }
      : isSync
        ? (...args: ReadonlyArray<unknown>) => {
            gateNow()
            return invoke(...args)
          }
        : async (...args: ReadonlyArray<unknown>) => {
            await awaitGate()
            return reply(() => invoke(...args))
          }
    Reflect.defineProperty(handle, key, { ...descriptor, value })
  }
}
