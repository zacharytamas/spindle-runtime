#!/usr/bin/env bun

import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { connect } from "node:net"
import process from "node:process"
import { BunHttpServer } from "@effect/platform-bun"
import { NodeHttpServer } from "@effect/platform-node"
import { Effect, Function, Stream } from "effect"
import type { Layer } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"

// M4-3b fix round 4: which listener keeps HTTP/1.1 pipelining when the first handler waits across event-loop tasks.
// `bun scripts/pipeline-probe.ts <listener> [options-json]` runs every case on one listener and prints one line each:
// bun (Bun.serve), node-http (the runtime's node:http createServer), effect-node (NodeHttpServer.layer over
// node:http) and effect-bun (BunHttpServer.layer over Bun.serve). The options go to Bun.serve.
const [listener = "bun", options = "{}"] = process.argv.slice(2)
const KiB = 1024
const SIZES: Record<string, number> = { small: KiB, big: 2 * KiB * KiB, large: 17 * KiB * KiB }
const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
// A timer, then real I/O: the first handler stays pending across several event-loop tasks.
const work = async () => {
  await pause(5)
  await readFile(new URL(import.meta.url))
}

type Kind = "small" | "big" | "large" | "chunked"
interface Seen {
  hung?: number
  aborted?: number
}
const seen: Seen = {}
const bytesOf = (size: number, fill: number) => new Uint8Array(size).fill(fill)

// One response per path: /small, /big and /large are ready bytes with their length, /chunked is three 1 KiB chunks a
// timer apart, /second answers at once, and /hang waits 300 ms and records when the listener saw the client leave.
const webResponse = async (path: string, signal: AbortSignal): Promise<Response> => {
  if (path === "/second") {
    return new Response("second", { headers: { "content-type": "text/plain" } })
  }
  if (path === "/hang") {
    seen.hung = performance.now()
    signal.addEventListener("abort", () => (seen.aborted = performance.now() - (seen.hung ?? 0)))
    await pause(300)
    return new Response("hang")
  }
  await work()
  const kind = path.slice(1) as Kind
  if (kind !== "chunked") {
    return new Response(bytesOf(SIZES[kind] ?? KiB, 97), {
      headers: { "content-type": "application/octet-stream", "content-length": String(SIZES[kind] ?? KiB) },
    })
  }
  let count = 0
  const body = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      await pause(5)
      if (count++ === 3) {
        controller.close()
      } else {
        controller.enqueue(bytesOf(KiB, 98))
      }
    },
  })
  return new Response(body, { headers: { "content-type": "application/octet-stream" } })
}

const nodeHandler = (request: IncomingMessage, response: ServerResponse) => {
  const controller = new AbortController()
  response.on("close", () => response.writableFinished || controller.abort())
  const send = async () => {
    const web = await webResponse(request.url ?? "/", controller.signal)
    response.writeHead(web.status, Object.fromEntries(web.headers))
    if (web.body !== null) {
      for await (const chunk of web.body) {
        response.write(chunk)
      }
    }
    response.end()
  }
  void send()
}

const effectApp = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const signal = yield* Effect.abortSignal
  const web = yield* Effect.promise(() => webResponse(new URL(request.originalUrl, "http://x").pathname, signal))
  const options = { status: web.status, contentType: web.headers.get("content-type") ?? "text/plain" }
  const { body } = web
  if (body === null || web.headers.has("content-length") || !request.url.endsWith("chunked")) {
    return HttpServerResponse.uint8Array(new Uint8Array(yield* Effect.promise(() => web.arrayBuffer())), options)
  }
  return HttpServerResponse.stream(
    Stream.fromReadableStream({ evaluate: () => body, onError: (cause) => cause }),
    options,
  )
}).pipe(Effect.scoped, Effect.interruptible)

// The client: every request on one socket in one write, every byte the server sent until it closes, and each response
// parsed by its own framing.
const exchange = (port: number, wire: string, leaveAfter?: number) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = []
    const socket = connect(port, "127.0.0.1", () => socket.write(wire))
    socket.on("data", (chunk) => chunks.push(chunk))
    socket.on("close", () => resolve(Buffer.concat(chunks)))
    socket.on("error", Function.constVoid)
    setTimeout(() => socket.destroy(), leaveAfter ?? 5000)
  })

const header = (lines: readonly string[], name: string) =>
  lines
    .find((line) => line.toLowerCase().startsWith(`${name}:`))
    ?.slice(name.length + 1)
    .trim()

const chunkedBody = (wire: Buffer, start: number) => {
  let at = start
  let size = 0
  for (;;) {
    const end = wire.indexOf("\r\n", at)
    if (end === -1) {
      return { size, at: wire.length, whole: false }
    }
    const length = Number.parseInt(wire.subarray(at, end).toString("latin1"), 16)
    at = end + 2
    if (length === 0) {
      return { size, at: at + 2, whole: at + 2 <= wire.length }
    }
    size += Math.min(length, wire.length - at)
    at += length + 2
    if (at > wire.length) {
      return { size, at: wire.length, whole: false }
    }
  }
}

const parse = (wire: Buffer) => {
  const replies: string[] = []
  let at = 0
  while (at < wire.length) {
    const end = wire.indexOf("\r\n\r\n", at)
    if (end === -1) {
      return [...replies, `partial head of ${wire.length - at} bytes`]
    }
    const lines = wire.subarray(at, end).toString("latin1").split("\r\n")
    const length = header(lines, "content-length")
    const encoding = header(lines, "transfer-encoding")
    at = end + 4
    let body: { readonly size: number; readonly at: number; readonly whole: boolean }
    if (encoding !== undefined) {
      body = chunkedBody(wire, at)
    } else if (length === undefined) {
      body = { size: wire.length - at, at: wire.length, whole: true }
    } else {
      body = {
        size: Math.min(Number(length), wire.length - at),
        at: at + Number(length),
        whole: at + Number(length) <= wire.length,
      }
    }
    at = body.at
    const framing = [length && `length ${length}`, encoding && `te ${encoding}`].filter(Boolean).join(" ")
    replies.push(`${lines[0]?.slice(9, 12)} [${framing}] ${body.size}${body.whole ? "" : " cut"}`)
  }
  return replies
}

const get = (path: string, last = false) =>
  `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n${last ? "Connection: close\r\n" : ""}\r\n`

const run = async (port: number) => {
  for (const kind of ["small", "big", "large", "chunked"] as const) {
    const wire = await exchange(port, get(`/${kind}`) + get("/second", true))
    console.log(`${listener} pipelined ${kind}+second: ${parse(wire).join(" | ") || "no bytes"}`)
  }
  const single = await exchange(port, get("/large", true))
  console.log(`${listener} single large: ${parse(single).join(" | ")}`)
  await exchange(port, get("/hang"), 50)
  await pause(400)
  console.log(
    `${listener} disconnect 50 ms after the request: ${seen.aborted === undefined ? "not seen" : `seen ${Math.round(seen.aborted)} ms after the handler started`}`,
  )
}

const serveEffect = (layer: Layer.Layer<HttpServer.HttpServer, unknown>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer
      yield* server.serve(effectApp)
      const address = server.address as { port: number }
      yield* Effect.promise(() => run(address.port))
    }).pipe(Effect.scoped, Effect.provide(layer)),
  )

if (listener === "bun") {
  const server = Bun.serve({
    port: 0,
    ...JSON.parse(options),
    fetch: (request) => webResponse(new URL(request.url).pathname, request.signal),
  })
  await run(server.port ?? 0)
  await server.stop(true)
} else if (listener === "node-http") {
  const server = createServer(nodeHandler)
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  await run((server.address() as { port: number }).port)
  server.closeAllConnections()
  server.close()
} else if (listener === "effect-node") {
  await serveEffect(NodeHttpServer.layer(() => createServer(), { port: 0, host: "127.0.0.1" }))
} else {
  await serveEffect(BunHttpServer.layer({ port: 0, hostname: "127.0.0.1", ...JSON.parse(options) }))
}
process.exit(0)
