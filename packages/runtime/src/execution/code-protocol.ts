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

// Code Execution section 3.4 and Runtime section 14.5: the export a run resolves and the arguments a function export
// takes, after the defaults.
export interface RunExecute {
  readonly fn: string
  readonly args: readonly unknown[]
}

// What the host posts to a Worker for one run. imports and execute.args hold plain data copied at admission, and
// modules maps each ./ path in the graph to its source. Admission always sets all three; a request built without them
// has no imports, no modules, and resolves the default export. ctrl is an 8-byte SharedArrayBuffer: index 0 is the
// interrupt flag and index 1 the wake sequence.
export interface RunRequest {
  readonly source: string
  readonly language: "typescript" | "javascript"
  readonly filename: string
  readonly memoryLimitBytes: number
  readonly imports?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly modules?: Readonly<Record<string, string>>
  readonly execute?: RunExecute
  readonly ctrl: SharedArrayBuffer
}

// What a run settles with before the handle adds its reports, logs, and duration. The host reports a Worker that was
// fenced off after a termination as terminated, and one that failed or exited as an error.
export type RunReply =
  | { readonly status: "success"; readonly result: unknown }
  | { readonly status: "error" | "memory" | "link_error" | "terminated"; readonly error: CodeExecutionError }

export interface CodeWorkerRun {
  // Interrupts the run. The reply arrives within SETTLE_FENCE_MS.
  readonly terminate: () => void
}

export interface CodeWorkerPool {
  // Starts a run on a Worker and calls done once with its reply, or returns undefined when every slot is taken.
  readonly start: (request: Omit<RunRequest, "ctrl">, done: (reply: RunReply) => void) => CodeWorkerRun | undefined
  // The slots in use: Workers that run, or that were fenced off and have not exited.
  readonly active: () => number
  readonly dispose: () => void
}
