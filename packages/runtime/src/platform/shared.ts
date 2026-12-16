import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { toIncomingMessage } from "@effect/platform-node/NodeHttpServerRequest"
import type { WebSocket as Served } from "@effect/platform-node/NodeWS"
import { Effect } from "effect"
import { lazyHttpServer } from "#runtime/platform/Platform.ts"
import type { Platform } from "#runtime/platform/Platform.ts"
import { someIndex } from "#runtime/untrusted.ts"

export { openChatTerminal } from "#runtime/platform/chat-terminal.ts"
export {
  keyId,
  open,
  openClassifications,
  openFor,
  seal,
  sealClassifications,
  sealFor,
  sha256Hex,
} from "#runtime/platform/cipher.ts"
export { isolateDefinitionLoads, readDefinition } from "#runtime/platform/definition-load.ts"
export { Interrupts, runMain, Terminations } from "#runtime/platform/interrupts.ts"
export { describeInWorker, invokeInWorker } from "#runtime/platform/invocation-host.ts"
export { processAlive } from "#runtime/platform/process-alive.ts"
export { readRegularFile } from "#runtime/platform/regular-file.ts"
export { renderTypesInWorker } from "#runtime/platform/typegen-host.ts"

// Keep the MCP SDK out of other commands and their workers.
export const serveMcp: Platform["serveMcp"] = (options) =>
  Effect.flatMap(
    Effect.promise(() => import("#runtime/platform/mcp.ts")),
    (mcp) => mcp.runStdioServer(options),
  )

export const processId = process.pid

export const unrefTimer: Platform["unrefTimer"] = (timer) => {
  timer.unref()
}

export const lazyCodeWorker: Platform["lazyCodeWorker"] = async (faults) => {
  const { codeWorkerPool } = await import("#runtime/platform/code-worker-host.ts")
  return codeWorkerPool(faults)
}

// Node 23 and early Node 24 lack import.meta.main. With --eval, argv[1] is user input, not an entry path.
export const isMain = (meta: ImportMeta): boolean => {
  if (meta.main !== undefined) {
    return meta.main
  }
  const [, entry] = process.argv
  if (entry === undefined || someIndex(process.execArgv, (arg) => /^(?:-[ep]|--(?:eval|print)(?:=|$))/u.test(arg))) {
    return false
  }
  try {
    const url = new URL(meta.url)
    return !url.search && !url.hash && realpathSync(fileURLToPath(url)) === realpathSync(entry)
  } catch {
    return false
  }
}

// M4-3b fix round 4: Bun serves through its node:http too. Bun.serve, and the Effect layer over it, drop every reply on
// a connection whose next request is pipelined while the first handler waits across an event-loop task, and Bun's
// node:http answers both in order. One listener also gives both runtimes the same framing and body limit.
export const HttpServerLive = lazyHttpServer(async () => {
  const [{ createServer }, { layerServer }, { WebSocket }] = await Promise.all([
    import("node:http"),
    import("@effect/platform-node/NodeHttpServer"),
    import("@effect/platform-node/NodeWS"),
  ])
  // ws, and Bun's shim of it, build each server WebSocket from this option and hand the upgraded socket to its
  // setSocket, which @types/ws leaves out. Bun's shim uses what setSocket returns. Question 1's test pins both.
  const found: unknown = Reflect.get(WebSocket.prototype, "setSocket")
  if (typeof found !== "function") {
    throw new TypeError("the WebSocket class has no setSocket")
  }
  const setSocket = found
  class Counted extends WebSocket {
    setSocket(socket: object, ...rest: unknown[]): unknown {
      webSockets.set(socket, this)
      this.on("pong", () => unanswered.delete(this))
      return setSocket.call(this, socket, ...rest)
    }
  }
  // M5-1: TCP keepalive finds the vanished peer of an idle stream, probing after 60 seconds, Spindle's choice. Question 3:
  // Bun's node:http sets no SO_KEEPALIVE, from this option or from setKeepAlive.
  const makeServer = (httpTimeouts: Parameters<Platform["HttpServerLive"]>[0]["httpTimeouts"]) => {
    const server = createServer({ keepAlive: true, keepAliveInitialDelay: 60_000, ...httpTimeouts })
    // server.close waits for idle HTTP keep-alive connections until their keepAliveTimeout (5s on Node) unless closed
    // when shutdown begins and as each in-flight response drains.
    let closing = false
    server.on("request", (_request, response) => {
      const drain = () => {
        if (closing) {
          server.closeIdleConnections()
        }
      }
      response.once("finish", drain)
      response.once("close", drain)
    })
    const originalClose = server.close.bind(server)
    server.close = (callback) => {
      closing = true
      const result = originalClose(callback)
      server.closeIdleConnections()
      return result
    }
    return server
  }
  return ({ port, host, gracefulShutdownTimeout, websocket, httpTimeouts }) =>
    layerServer(() => makeServer(httpTimeouts), {
      port,
      host,
      gracefulShutdownTimeout,
      // Rule 29: with permessage-deflate off, ws never parses an extension header.
      websocket: { ...websocket, perMessageDeflate: false, WebSocket: Counted },
    })
})

// Each upgraded socket's WebSocket. Bun's WebSocket writes beneath the socket, whose writableLength stays 0, while
// bufferedAmount counts its pending bytes on both runtimes, and on Node includes the socket's writableLength.
const webSockets = new WeakMap<object, Served>()
// The WebSockets whose last ping has had no pong.
const unanswered = new WeakSet<Served>()

export const outboundBytes: Platform["outboundBytes"] = (request) =>
  webSockets.get(toIncomingMessage(request).socket)?.bufferedAmount ?? 0

export const terminate: Platform["terminate"] = (request) => {
  webSockets.get(toIncomingMessage(request).socket)?.terminate()
}

export const heartbeat: Platform["heartbeat"] = (request) => {
  const ws = webSockets.get(toIncomingMessage(request).socket)
  if (ws === undefined) {
    return true
  }
  if (unanswered.has(ws)) {
    ws.terminate()
    return false
  }
  unanswered.add(ws)
  ws.ping()
  return true
}
