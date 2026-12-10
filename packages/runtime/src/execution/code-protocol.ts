import type { CodeExecutionError } from "@standardagents/spec"

const MiB = 1024 * 1024

// Code execution design note rule 7: the heap limit a run gets, the ceiling a larger request clamps to, and the stack cap.
export const DEFAULT_MEMORY_LIMIT_BYTES = 64 * MiB
export const MAX_MEMORY_LIMIT_BYTES = 256 * MiB
export const STACK_LIMIT_BYTES = MiB

// Rule 8: a terminated run settles after this long even when its Worker does not unwind, and a Worker that has not
// unwound by the second deadline is killed.
export const SETTLE_FENCE_MS = 25
export const QUARANTINE_HARD_KILL_MS = 250

// Rule 3: the idle Workers a supervisor keeps, and the runs it lets execute at once.
export const WARM_POOL_SIZE = 4
export const MAX_ACTIVE_WORKERS = 32

// Rule 15: what one value crossing the sandbox boundary may hold, and the async bridge calls a run may have pending.
export const MAX_TRANSFER_DEPTH = 256
export const MAX_TRANSFER_NODES = 100_000
export const MAX_TRANSFER_BYTES = 16 * MiB
export const MAX_PENDING_BRIDGES = 1024

// Rule 18: what a run's handle retains of its reports and its captured console.
export const MAX_REPORTS = 10_000
export const MAX_REPORT_BYTES = 16 * MiB
export const MAX_LOGS = 1000
export const MAX_LOG_BYTES = 4 * MiB

// Rule 15: one value in the transfer encoding code-marshal.ts defines. fns and promises map the encoding's local
// function and promise indexes to the ids the bridge gave them.
export interface Transfer {
  readonly json: string
  readonly buffers: readonly ArrayBuffer[]
  readonly fns: readonly number[]
  readonly promises: readonly number[]
}

// Rule 16: a thrown value as it crosses the boundary, without a stack.
export interface BridgeError {
  readonly name: string
  readonly message: string
}

// Code Execution section 3.4 and Runtime section 14.5: the export a run resolves, and the arguments a function export
// takes. A request without args passes none.
export interface RunExecute {
  readonly fn: string
  readonly args?: Transfer
}

// What the host posts to a Worker for one run. imports maps each bare specifier to its export names, and values holds the
// options.imports record; globals names each module-scope global, and values holds the options.globals record. report
// and console add those globals. modules maps each ./ path in the graph to its source. ctrl is an 8-byte
// SharedArrayBuffer: index 0 is the interrupt flag and index 1 the wake sequence. port carries every later message of
// the run in both directions, the reply included; a request without one gets its reply on the Worker's own port.
export interface RunRequest {
  readonly source: string
  readonly language: "typescript" | "javascript"
  readonly filename: string
  readonly memoryLimitBytes: number
  readonly imports?: { readonly names: Readonly<Record<string, readonly string[]>>; readonly values: Transfer }
  readonly globals?: { readonly names: readonly string[]; readonly values: Transfer }
  readonly report?: boolean
  readonly console?: boolean
  readonly modules?: Readonly<Record<string, string>>
  readonly execute?: RunExecute
  readonly ctrl: SharedArrayBuffer
  readonly port?: unknown
}

// What a run settles with before the handle adds its reports, logs, and duration. The host reports a Worker that was
// fenced off after a termination as terminated, and one that failed or exited as an error.
export type RunReply =
  | { readonly status: "success"; readonly result: unknown }
  | { readonly status: "error" | "memory" | "link_error" | "terminated"; readonly error: CodeExecutionError }

// A reply as the Worker sends it: a success holds its result encoded.
export type WireReply =
  | Exclude<RunReply, { readonly status: "success" }>
  | { readonly status: "success"; readonly result: Transfer }

export type LogLevel = "log" | "info" | "warn" | "error" | "debug"

// Rule 16: what the host sends a Worker during a run. Each reply answers the call with the same callId; promise names a
// host promise the sandbox holds, and invoke_sandbox_fn calls a sandbox function the host holds.
export type HostMessage =
  | { readonly type: "sync_ok"; readonly callId: number; readonly value: Transfer }
  | { readonly type: "sync_err"; readonly callId: number; readonly error: BridgeError }
  | { readonly type: "async_pending"; readonly callId: number; readonly promise: number }
  | { readonly type: "async_settled"; readonly promise: number; readonly value: Transfer }
  | { readonly type: "async_settled"; readonly promise: number; readonly error: BridgeError }
  | { readonly type: "invoke_sandbox_fn"; readonly cbCallId: number; readonly fn: number; readonly args: Transfer }

// Rule 16: what a Worker sends the host during a run, in order, ending with done. sb_promise_settled settles a sandbox
// promise the host holds, by the id its transfer gave it.
export type WorkerMessage =
  | { readonly type: "call_host"; readonly callId: number; readonly fn: number; readonly args: Transfer }
  | { readonly type: "report"; readonly callId: number; readonly value: Transfer }
  | {
      readonly type: "console"
      readonly level: LogLevel
      // Each transfer is a list of consecutive arguments: all of them in one, or one argument in each.
      readonly args: readonly Transfer[]
      readonly timestamp: number
    }
  | { readonly type: "cb_settled"; readonly cbCallId: number; readonly value: Transfer }
  | { readonly type: "cb_settled"; readonly cbCallId: number; readonly error: BridgeError }
  | { readonly type: "sb_promise_settled"; readonly promise: number; readonly value: Transfer }
  | { readonly type: "sb_promise_settled"; readonly promise: number; readonly error: BridgeError }
  | { readonly type: "done"; readonly reply: WireReply }

export interface CodeWorkerRun {
  // Interrupts the run. The reply arrives within SETTLE_FENCE_MS.
  readonly terminate: () => void
  // Sends the Worker a message and wakes it if it waits.
  readonly post: (message: HostMessage) => void
  // Resolves once the run's Worker no longer holds a slot: back in the warm pool, or exited.
  readonly freed: Promise<void>
}

export interface CodeWorkerPool {
  // Starts a run on a Worker and calls done once with its reply, or returns undefined when every slot is taken. Each
  // message the Worker sends before its reply goes to receive.
  readonly start: (
    request: Omit<RunRequest, "ctrl" | "port">,
    done: (reply: RunReply) => void,
    receive?: (message: WorkerMessage) => void,
  ) => CodeWorkerRun | undefined
  // The slots in use: Workers that run, or that were fenced off and have not exited.
  readonly active: () => number
  // Total Worker threads owned by the pool (active or idle), dropping to zero once exited.
  readonly size: () => number
  readonly dispose: () => Promise<void>
}
