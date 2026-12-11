import type { ThreadState } from "@standardagents/spec"
import { vi } from "vitest"
import type { RuntimeStreamHost } from "#runtime/execution/runtime-streams.ts"

export const streamOptions = (runtimeStreams: RuntimeStreamHost) => ({
  supervisor: { scanScope: "database" as const, runtimeStreams },
})

export const configured = (state: ThreadState) => {
  if (!state.runtimeStreams) {
    throw new Error("Configured host missing from ThreadState.runtimeStreams")
  }
  return state.runtimeStreams
}

export const connect = async (state: ThreadState) => {
  const result = await configured(state).open({ capability: "echo" })
  if (!result.ok) {
    throw new Error(result.error)
  }
  return result.stream
}

export const peer = (sink: ConstructorParameters<typeof WritableStream<Uint8Array>>[0] = {}) => {
  const source = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  const cancel = vi.fn<(reason?: unknown) => void>()
  const abort = vi.fn<(reason?: unknown) => void>()
  const close = vi.fn<(reason?: string) => void>()
  let disconnect: ((reason?: string) => void) | undefined
  const connection = {
    ok: true as const,
    readable: new ReadableStream<Uint8Array>({ start: source.resolve, cancel }),
    writable: new WritableStream<Uint8Array>({ abort, ...sink }),
    close,
    onDisconnect: (listener: (reason?: string) => void) => {
      disconnect = listener
      return () => {
        disconnect = undefined
      }
    },
  }
  return {
    connection,
    host: { open: vi.fn(() => Promise.resolve(connection)) },
    source: source.promise,
    disconnect: (reason: string) => disconnect?.(reason),
    cancel,
    abort,
    close,
  }
}
