# Platform adapter instructions

These rules apply to modules under `packages/runtime/src/platform/`.

## Import platform packages by subpath only

Import `@effect/platform-node` and `@effect/platform-bun` by subpath only (`@effect/platform-node/NodeServices`, `@effect/platform-bun/BunServices`, `@effect/platform-node/NodeHttpServer`, `@effect/platform-node/NodeWS`). `spindle/no-platform-barrel` forbids package barrel imports and re-exports so CLI startup and worker loads stay light.

Keep heavy adapters (`SqliteLive`, `HttpServerLive`, `lazyCodeWorker`, `describeInWorker`, `invokeInWorker`, and `serveMcp`) behind lazy dynamic `import()`.

## Preserve graceful HTTP shutdown

Server design rule 25 governs HTTP shutdown in `packages/runtime/src/platform/shared.ts`.

- Do not call `server.closeIdleConnections()` from a response `finish` or `close` handler. On Node, `response.finished` can become true while megabytes of response bytes are still buffered in the socket, so server-wide `closeIdleConnections()` truncates other concurrent responses.
- Track active responses per socket with a `WeakMap<Socket, number>` keyed by `request.socket ?? response.socket`, not `response.socket` alone. On pipelined HTTP/1.1 keep-alive connections, Node leaves `response.socket` as `null` on a queued second response until the first response finishes writing. End the socket only when its active count reaches zero during shutdown (`closing && !socket.destroyed && !socket.writableEnded`).
- Verify shutdown edits on both Node and Bun with `packages/runtime/test/platform/http-shutdown.test.ts`.
