import { type Duration, Effect, type FileSystem, Layer, type Path, type Stdio, type Terminal } from "effect"
import type { HttpServer } from "effect/http/HttpServer"
import type { ServeError } from "effect/http/HttpServerError"
import type { HttpServerRequest } from "effect/http/HttpServerRequest"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import type * as BunPlatform from "#runtime/platform/bun.ts"
import type * as NodePlatform from "#runtime/platform/node.ts"

export interface Platform {
  readonly isolateDefinitionLoads: typeof import("#runtime/platform/definition-load.ts").isolateDefinitionLoads
  readonly readDefinition: typeof import("#runtime/platform/definition-load.ts").readDefinition
  readonly isMain: (meta: ImportMeta) => boolean
  readonly openChatTerminal: typeof import("#runtime/platform/chat-terminal.ts").openChatTerminal
  readonly platformName: "node" | "bun"
  readonly PlatformLive: Layer.Layer<
    ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Stdio.Stdio | Terminal.Terminal
  >
  // disableWAL leaves the journal mode as the file has it, so an open that may refuse writes nothing (server rule 23).
  readonly SqliteLive: (options: {
    readonly filename: string
    readonly disableWAL?: boolean
  }) => Layer.Layer<SqlClient, SqlError>
  readonly runMain: typeof import("#runtime/platform/interrupts.ts").runMain
  readonly processAlive: (pid: number) => Effect.Effect<boolean>
  // The holder record names the process that runs an execution, so that a person can find it.
  readonly processId: number
  readonly Interrupts: typeof import("#runtime/platform/interrupts.ts").Interrupts
  readonly Terminations: typeof import("#runtime/platform/interrupts.ts").Terminations
  // Design note rules 31 to 33: the synchronous cipher of thread_env and the key's identifier.
  readonly seal: (key: Uint8Array, threadId: string, name: string, plaintext: string) => string
  readonly open: (key: Uint8Array, threadId: string, name: string, envelope: string) => string
  // M4-3b fix round 1, F4: a tree's sealed classifications, under a purpose no thread_env row's envelope shares.
  readonly sealClassifications: (key: Uint8Array, rootId: string, plaintext: string) => string
  readonly openClassifications: (key: Uint8Array, rootId: string, envelope: string) => string
  // M4-6: a bootstrap request's envelopes, each under its own purpose tuple, which store/sealed.ts alone names.
  readonly sealFor: (key: Uint8Array, purpose: ReadonlyArray<string>, plaintext: string) => string
  readonly openFor: (key: Uint8Array, purpose: ReadonlyArray<string>, envelope: string) => string
  readonly keyId: (key: Uint8Array) => string
  // Server rule 8: an API key's digest, computed without yielding to the event loop.
  readonly sha256Hex: (text: string) => string
  // Server design note rule 1: the HTTP listener that spindle serve binds. Core code sees only HttpServer. Rule 25: on
  // close it stops accepting and lets in-flight requests finish within the graceful timeout.
  readonly HttpServerLive: (options: {
    readonly port: number
    readonly host: string
    readonly gracefulShutdownTimeout: Duration.Input
    // Client API rule 31: a client frame larger than maxPayload bytes closes its connection with 1009.
    readonly websocket?: { readonly maxPayload: number }
    // Node's HTTP timeouts, in milliseconds. Left out, Node's defaults hold. None of them reaches an upgraded socket.
    readonly httpTimeouts?: {
      readonly keepAliveTimeout: number
      readonly headersTimeout: number
      readonly requestTimeout: number
      readonly connectionsCheckingInterval: number
    }
  }) => Layer.Layer<HttpServer, ServeError>
  // Client API rule 32: the bytes written to a request's connection that the kernel has not taken yet. M5-1 question 1:
  // on Bun this reads 0, because Bun's WebSocket writes beneath the socket object its node:http hands over.
  readonly outboundBytes: (request: HttpServerRequest) => number
}

// Loading node:sqlite prints a warning on Node 22. Load the driver only when a command opens a database.
export const lazySqlite =
  (load: () => Promise<{ SqliteClient: { layer: Platform["SqliteLive"] } }>): Platform["SqliteLive"] =>
  (options) =>
    Layer.unwrap(Effect.promise(load).pipe(Effect.map(({ SqliteClient }) => SqliteClient.layer(options))))

// The HTTP server modules load the WebSocket library, so a command loads them only when it serves.
export const lazyHttpServer =
  (load: () => Promise<Platform["HttpServerLive"]>): Platform["HttpServerLive"] =>
  (options) =>
    Layer.unwrap(Effect.promise(load).pipe(Effect.map((live) => live(options))))

// Each adapter implements the contract, and the contract names every key the adapter exports.
type Implements<Contract extends Record<keyof Module, unknown>, Module extends Contract> = Module
export type Implementations = [Implements<Platform, typeof NodePlatform>, Implements<Platform, typeof BunPlatform>]
