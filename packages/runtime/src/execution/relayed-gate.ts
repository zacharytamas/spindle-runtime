import type { ThreadState } from "@standardagents/spec"
import { Data } from "effect"

// Design note rule C13: the one error of every method that rule C1 refuses on a handle to another thread.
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

// Rule C1: each of these starts a run on the target in the caller's call, runs a target hook, or changes what the
// target's later runs read with no policy for the source's secrets.
// Rule C13: the refusal comes before the arguments and the chain check, and registers nothing.
export const refusedMethods = () =>
  ({
    invokeTool: refuse("invokeTool"),
    injectMessage: refuse("injectMessage"),
    updateMessage: refuse("updateMessage"),
    deleteMessage: refuse("deleteMessage"),
    setEnv: refuse("setEnv"),
    writeFile: refuse("writeFile"),
    unlinkFile: refuse("unlinkFile"),
    mkdirFile: refuse("mkdirFile"),
    rmdirFile: refuse("rmdirFile"),
    moveFile: refuse("moveFile"),
    renameFile: refuse("renameFile"),
    runAgent: refuse("runAgent"),
  }) satisfies Partial<ThreadState>

type RefusedMethod = keyof ReturnType<typeof refusedMethods>
type ThreadStateMethodKey = {
  [K in keyof ThreadState]-?: NonNullable<ThreadState[K]> extends (...args: never[]) => unknown ? K : never
}[keyof ThreadState]
type UngatedMethod = RefusedMethod | "stopSession" | "notifyParent" | "setStatus"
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
  queueMessage: "async",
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
  setValue: "async",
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

const ungated: ReadonlySet<string> = new Set([
  ...Object.keys(refusedMethods()),
  "stopSession",
  "notifyParent",
  "setStatus",
])

export interface StoreGate {
  readonly gateNow: () => unknown
  readonly awaitGate: () => Promise<unknown>
}

// Rule C14 and review finding 6: every allowed method of a relayed handle passes the store gate before it reads any
// argument, so no getter of an argument runs for a handle whose chain has ended. Recheck regression 1: a method that
// returns a Promise awaits the gate, so it waits for a connection another transaction holds. Any future extension method
// not listed in ungated or gateKind is gated as async by default.
export const gateFirst = (handle: ThreadState, { gateNow, awaitGate }: StoreGate) => {
  for (const key of Object.keys(handle)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(handle, key)
    const method: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined
    if (typeof method !== "function" || ungated.has(key)) continue
    // Handle methods are closures over state/bridge that do not read `this`, so direct invocation avoids Reflect.apply.
    const invoke = method as (...args: ReadonlyArray<unknown>) => unknown
    const isSync = Object.hasOwn(gateKind, key) && gateKind[key as GatedMethod] === "sync"
    const value = isSync
      ? (...args: ReadonlyArray<unknown>) => {
          gateNow()
          return invoke(...args)
        }
      : async (...args: ReadonlyArray<unknown>) => {
          await awaitGate()
          return invoke(...args)
        }
    Reflect.defineProperty(handle, key, { ...descriptor, value })
  }
}
