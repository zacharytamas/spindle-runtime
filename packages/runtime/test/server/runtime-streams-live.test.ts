import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { RuntimeByteStream } from "@standardagents/spec"
import { Context, Effect, Layer } from "effect"
import { HttpServer } from "effect/http"
import { ok, quiet } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { HttpServerLive } from "#platform"
import { createThread } from "#runtime/execution/trigger.ts"
import { requestApp } from "#runtime/server/request.ts"
import { connect, peer, streamOptions } from "#runtime/test/execution/runtime-stream-fixtures.ts"
import { credential } from "#runtime/test/server/app.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { deleted, responseBody } from "#runtime/test/server/purge-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const listen = Effect.gen(function* () {
  const listener = yield* Layer.build(
    HttpServerLive({ host: "127.0.0.1", port: 0, gracefulShutdownTimeout: "1 second" }),
  )
  yield* HttpServer.serveEffect(requestApp()).pipe(Effect.provideContext(listener))
  const { address } = Context.get(listener, HttpServer.HttpServer)
  expect.assert("port" in address)
  const { headers } = yield* credential
  const { id } = yield* createThread("assistant")
  const url = `http://127.0.0.1:${address.port}/threads/${id}`
  const call = (path: string, init: RequestInit) =>
    Effect.promise((signal) => fetch(url + path, { headers, ...init, signal }))
  yield* receipt(yield* call("/messages", writeBody("POST", { role: "user", content: "echo" }, headers)))
  return { call, id }
})

const echoHost = () => {
  const chunks: Uint8Array[] = []
  const remote = peer({
    write: (chunk) => {
      chunks.push(chunk)
    },
    // Only a forwarded half-close can produce a reply. Leave EOF pending until the HTTP action.
    close: async (): Promise<void> => {
      const source = await remote.source
      for (const chunk of chunks) {
        source.enqueue(chunk)
      }
    },
  })
  return remote
}

const exchange = async (stream: RuntimeByteStream) => {
  const writer = stream.writable.getWriter()
  try {
    await writer.write(Uint8Array.of(0, 255))
    await writer.write(Uint8Array.of(7))
    await writer.write(Uint8Array.of(2, 3))
  } finally {
    writer.releaseLock()
  }
  await stream.writable.close()
  const reader = stream.readable.getReader()
  const bytes: number[] = []
  while (bytes.length < 5) {
    const result = await reader.read()
    if (result.done) {
      throw new Error("Echo ended early")
    }
    for (const byte of result.value) {
      bytes.push(byte)
    }
  }
  return { bytes, reader, stream }
}

const project = () => {
  const remote = echoHost()
  const ready = Promise.withResolvers<Awaited<ReturnType<typeof exchange>>>()
  const echo = defineTool({
    description: "Read the echo after half-close and wait for teardown",
    execute: async (state) => {
      try {
        const reply = await exchange(await connect(state))
        ready.resolve(reply)
        await reply.stream.closed
        return ok("closed")
      } catch (error) {
        ready.reject(error)
        throw error
      }
    },
  })
  const provider = new ScriptedProvider([{ toolCalls: [{ name: "echo", arguments: {} }] }, { text: "done" }])
  const layer = makeLayer({ provider, tools: { echo } }, streamOptions(remote.host))
  return { layer, remote, ready: quiet(ready.promise) }
}

const stopped = Effect.fn(function* (response: Response) {
  expect(yield* responseBody(response, 200)).toEqual({ status: "stopped" })
})

describe("live runtime streams", () => {
  for (const action of ["POST /stop", "DELETE /threads/{id}"]) {
    it.live(`echoes ordered bytes after half-close and aborts the tool stream on ${action}`, () => {
      const { layer, remote, ready } = project()
      return Effect.gen(function* () {
        const { call, id } = yield* listen
        const { bytes, reader, stream } = yield* Effect.promise(() => ready)
        try {
          expect(bytes).toEqual([0, 255, 7, 2, 3])
          expect(remote.host.open).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ threadId: id, capability: "echo" }),
          )
          expect(remote.close).not.toHaveBeenCalled()
          const outcome = () => Effect.promise(() => Promise.race([stream.closed, Promise.resolve("pending")]))
          expect(yield* outcome()).toBe("pending")
          const locked = Promise.allSettled([reader.closed])
          const stop = action === "POST /stop"
          const response = yield* stop ? call("/stop", { method: "POST" }) : call("", { method: "DELETE" })
          yield* stop ? stopped(response) : deleted(response, [id])
          expect(yield* outcome()).toEqual({ ok: false, error: expect.any(String) })
          expect(yield* Effect.promise(() => locked)).toMatchObject([{ status: "rejected" }])
          expect(remote.close).toHaveBeenCalledOnce()
        } finally {
          reader.releaseLock()
          stream.close("test cleanup")
        }
      }).pipe(Effect.timeout("4 seconds"), Effect.scoped, Effect.provide(layer))
    })
  }
})
