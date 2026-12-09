#!/usr/bin/env node

import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import process from "node:process"
import { Effect } from "effect"
import { decodeScript } from "#runtime/providers/script.ts"
import { describeCause } from "#runtime/untrusted.ts"

const USAGE = `Usage: recording-endpoint --script <file> --log <file> [--port <n>]

Serves POST /v1/chat/completions on 127.0.0.1 and answers request k with response k of a --script file, the format
that spindle run --script reads. With repeat, the last response answers every later request. A request past the end
gets a 400. Each request body is appended to the log as one line of JSON before the answer is sent, so the log keeps
every request across runs. When ready it prints one line, listening http://127.0.0.1:<port>/v1, which a lane exports as
SPINDLE_TEST_BASE_URL. The port is one the system picks unless --port names one. It exits on SIGINT or SIGTERM.

Run with --conditions=spindle-source, or run pnpm build first, because #runtime resolves to dist otherwise.`

const args = process.argv.slice(2)
const option = (name: string) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}
const scriptFile = option("script")
const logFile = option("log")
if (scriptFile === undefined || logFile === undefined) {
  console.error(USAGE)
  process.exit(2)
}

const script = await Effect.runPromise(decodeScript(fs.readFileSync(scriptFile, "utf8"))).catch((error) => {
  console.error(`recording-endpoint: ${scriptFile} is not a valid script: ${describeCause(error)}`)
  return process.exit(2)
})
if (script.responses.some((response) => response.chunks !== undefined)) {
  console.error("recording-endpoint: a script for the endpoint cannot use chunks, because they are not wire events")
  process.exit(2)
}

type Response = (typeof script.responses)[number]

let calls = 0
const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }

const message = (response: Response) => {
  const toolCalls = (response.toolCalls ?? []).map((call) => {
    calls += 1
    const id = call.id ?? `call_${calls}`
    return { id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }
  })
  return {
    content: typeof response.text === "string" ? response.text : null,
    ...(response.reasoning === undefined ? {} : { reasoning_content: response.reasoning }),
    ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
    finish_reason: toolCalls.length === 0 ? "stop" : "tool_calls",
  }
}

const events = (response: Response) => {
  const { content, reasoning_content, tool_calls, finish_reason } = message(response)
  const delta = (value: object) => ({ choices: [{ index: 0, delta: value }] })
  const chunks = [
    ...(reasoning_content === undefined ? [] : [delta({ reasoning_content })]),
    ...(content === null ? [] : [delta({ content })]),
    ...(tool_calls ?? []).map((call, index) => delta({ tool_calls: [{ index, ...call }] })),
    { choices: [{ index: 0, delta: {}, finish_reason }], usage },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`)
  return [...chunks, "data: [DONE]\n\n"].join("")
}

const completion = (response: Response, k: number) => {
  const { finish_reason, ...answer } = message(response)
  return {
    id: `recorded-${k}`,
    choices: [{ index: 0, message: { role: "assistant", ...answer }, finish_reason }],
    usage,
  }
}

const send = (res: http.ServerResponse, status: number, type: string, body: string) => {
  res.writeHead(status, { "content-type": type })
  res.end(body)
}
const refuse = (res: http.ServerResponse, status: number, text: string, code = "invalid_request") =>
  send(res, status, "application/json", JSON.stringify({ error: { message: text, code } }))

let received = 0

const answer = (res: http.ServerResponse, body: string) => {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    fs.appendFileSync(logFile, `${JSON.stringify({ unparsed: body })}\n`)
    return refuse(res, 400, "The request body is not JSON")
  }
  fs.appendFileSync(logFile, `${JSON.stringify(parsed)}\n`)
  received += 1
  const response = script.responses[received - 1] ?? (script.repeat === true ? script.responses.at(-1) : undefined)
  if (response === undefined) {
    return refuse(res, 400, `The script has no response for request ${received}`)
  }
  if (response.error !== undefined) {
    return refuse(res, response.error.statusCode ?? 500, response.error.message, response.error.code ?? "unknown")
  }
  const streamed = typeof parsed === "object" && parsed !== null && "stream" in parsed && parsed.stream === true
  if (streamed) {
    return send(res, 200, "text/event-stream", events(response))
  }
  send(res, 200, "application/json", JSON.stringify(completion(response, received)))
}

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on("data", (chunk: Buffer) => chunks.push(chunk))
  req.on("end", () => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      return refuse(res, 404, `No route for ${req.method} ${req.url}`, "not_found")
    }
    answer(res, Buffer.concat(chunks).toString("utf8"))
  })
})

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => process.exit(0))
}

server.listen(Number(option("port") ?? 0), "127.0.0.1", () => {
  console.log(`listening http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`)
})
