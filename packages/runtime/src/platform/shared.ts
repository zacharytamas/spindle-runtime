import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { lazyHttpServer } from "#runtime/platform/Platform.ts"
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
export { processAlive } from "#runtime/platform/process-alive.ts"

export const processId = process.pid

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
  const [{ createServer }, { layerServer }] = await Promise.all([
    import("node:http"),
    import("@effect/platform-node/NodeHttpServer"),
  ])
  return ({ port, host, gracefulShutdownTimeout }) =>
    layerServer(() => createServer(), { port, host, gracefulShutdownTimeout })
})
