import { Array as Arr, Cause, Effect, Layer, Option, Predicate, Schema, Semaphore, Sink, Stdio, Stream } from "effect"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as McpSchema from "effect/ai/McpSchema"
import * as McpServer from "effect/ai/McpServer"
import { withinMillis } from "#runtime/execution/deadline.ts"
import { objectInputError, snapshotObject } from "#runtime/invocation/input.ts"
import type { InteractiveResult } from "#runtime/invocation/interactive-result.ts"
import { failure } from "#runtime/invocation/result.ts"
import type { InvocationResult } from "#runtime/invocation/result.ts"
import type { WorkspaceBinding } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { runDescribeWorker, runInvokeWorker } from "#runtime/platform/invocation-host.ts"
import { interactiveTools } from "#runtime/platform/mcp-interactive.ts"
import type { Sessions } from "#runtime/platform/mcp-interactive.ts"
import type { Routes } from "#runtime/providers/routes.ts"
import { parseJson } from "#runtime/store/json.ts"
import type { JsonObject } from "#runtime/store/json.ts"
import { everyIndex, someIndex } from "#runtime/untrusted.ts"

interface Options {
  readonly tools: ReadonlyMap<string, ToolRegistration>
  readonly routes: Routes
  readonly workspace: WorkspaceBinding
  readonly version: string
  readonly sessions?: Sessions
  readonly timeoutMs: number
}

const workerLimit = 4
const decodeTool = Schema.decodeUnknownEffect(McpSchema.Tool)
const isRequest = Schema.is(McpSchema.JsonRpcRequest)
const isNotification = Schema.is(McpSchema.JsonRpcNotification)
const isResponse = Schema.is(McpSchema.JsonRpcResponse)
const isEnvelope = (message: unknown) => {
  if (Predicate.isObject(message) && "method" in message) {
    return "id" in message ? isRequest(message) : isNotification(message)
  }
  return isResponse(message)
}

type Call = (payload: JsonObject, deadline: bigint) => Effect.Effect<InvocationResult | InteractiveResult>

const reply = (result: InvocationResult | InteractiveResult) => {
  if (result.ok && "response" in result) {
    return new McpSchema.CallToolResult({
      structuredContent: result.response,
      content: [McpSchema.TextContent.make({ text: JSON.stringify(result.response) })],
    })
  }
  const text = result.ok ? result.text : `${result.code}: ${result.message}`
  return new McpSchema.CallToolResult({
    content: [McpSchema.TextContent.make({ text })],
    ...(!result.ok && { isError: true }),
  })
}

const supported = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2024_11_05,
] as const
const notReady = new McpSchema.InvalidRequest({ message: "Initialize the MCP session before using tools." })

// Effect dispatches ID-less requests as notifications, even for methods that start workers.
const isIdlessRequest = (message: unknown) =>
  Predicate.isObject(message) &&
  !("id" in message) &&
  typeof message.method === "string" &&
  !message.method.startsWith("notifications/")

const sessionStdio = (stdio: Stdio.Stdio) => {
  let ready = false
  // Effect decodes this notification only for an established session, including in a batch.
  const protocols = Arr.map(supported, (protocol): McpProtocol.ProtocolAdapter => ({
    ...protocol,
    payloadCodecs(rpc) {
      const codecs = protocol.payloadCodecs(rpc)
      if (!rpc._tag.endsWith("/notifications/initialized")) {
        return codecs
      }
      return {
        ...codecs,
        decode: (input) =>
          Effect.tap(codecs.decode(input), () =>
            Effect.sync(() => {
              ready = true
            }),
          ),
      }
    },
  }))
  const handshake = McpServer.middleware((effect) => (ready ? effect : Effect.fail(notReady)))
  const invalid = new McpSchema.InvalidRequest({ message: "Invalid Request" })
  const reject = (id: McpSchema.RequestId | null, { code, message }: McpSchema.InvalidRequest) =>
    Stream.make(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`).pipe(
      Stream.run(stdio.stdout()),
      Effect.as(""),
    )
  const admit = (line: string) => {
    const message = parseJson(line)
    if (message === undefined) {
      return Effect.succeed(line)
    }
    if (Array.isArray(message)) {
      if (!everyIndex(message, isEnvelope)) {
        return reject(null, invalid)
      }
      if (!someIndex(message, isIdlessRequest)) {
        return Effect.succeed(line)
      }
      const batch = message.filter((item) => !isIdlessRequest(item))
      return Effect.succeed(batch.length === 0 ? "" : JSON.stringify(batch))
    }
    if (!isEnvelope(message)) {
      return reject(null, invalid)
    }
    if (isIdlessRequest(message)) {
      return Effect.succeed("")
    }
    if (!ready && isRequest(message) && (message.method === "tools/list" || message.method === "tools/call")) {
      return reject(message.id, notReady)
    }
    return Effect.succeed(line)
  }
  const transport = Stdio.make({
    ...stdio,
    stdin: stdio.stdin.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapEffect(admit),
      Stream.map((line) => `${line}\n`),
      Stream.encodeText,
      Stream.ignore,
    ),
    stdout: () => stdio.stdout().pipe(Sink.catch(() => Effect.void)),
  })
  return { transport, protocols, handshake: handshake.layer }
}

export const runStdioServer = ({ tools, routes, workspace, timeoutMs, version, sessions }: Options) =>
  Effect.gen(function* () {
    const routeEntries = [...routes]
    const interactive = yield* interactiveTools(tools, sessions, workspace, routeEntries)
    const slots = yield* Semaphore.make(workerLimit)
    const list = Effect.gen(function* () {
      const result = yield* withinMillis(timeoutMs, (deadline) =>
        Effect.forEach(
          tools,
          ([alias, tool]) =>
            Effect.map(slots.withPermits(1)(runDescribeWorker({ alias, tool }, deadline)), (item) => ({ alias, item })),
          { concurrency: workerLimit },
        ),
      )
      if (Option.isNone(result)) {
        return yield* new McpSchema.InternalError({ message: "Tool discovery timed out." })
      }
      const descriptions: McpSchema.Tool[] = []
      for (const { alias, item } of result.value) {
        if ("ok" in item) {
          return yield* new McpSchema.InternalError({
            message: `Cannot publish tool. Run spindle tools describe ${alias} for details.`,
          })
        }
        descriptions.push(yield* decodeTool(interactive ? interactive.describe(item) : item))
      }
      if (interactive) {
        descriptions.push(yield* decodeTool(interactive.answer))
      }
      return descriptions.toSorted((a, b) => (a.name < b.name ? -1 : 1))
    }).pipe(
      Effect.catchTag("SchemaError", () =>
        Effect.fail(new McpSchema.InternalError({ message: "Cannot publish tool schema." })),
      ),
    )
    const resolveCall = (alias: string): Call | undefined => {
      const tool = tools.get(alias)
      if (interactive && (alias === interactive.answer.name || tool?.completion === "interactive")) {
        return (payload, deadline) => interactive.call(alias, payload, deadline)
      }
      if (tool) {
        return (payload, deadline) =>
          runInvokeWorker({ alias, tool, workspace, payload, routes: routeEntries }, deadline)
      }
    }
    const call = Effect.fnUntraced(function* (alias: string, args: Readonly<Record<string, unknown>>) {
      const invoke = resolveCall(alias)
      if (!invoke) {
        return yield* new Cause.NoSuchElementError()
      }
      const result = yield* withinMillis(timeoutMs, (deadline) => {
        const snapshot = snapshotObject(args)
        if (!snapshot) {
          return Effect.succeed(failure("invalid_input", objectInputError))
        }
        return slots.withPermits(1)(invoke(snapshot.input, deadline))
      })
      return reply(Option.getOrElse(result, () => failure("timeout")))
    })
    const { transport, protocols, handshake } = sessionStdio(yield* Stdio.Stdio)
    return yield* McpServer.layerStdio({
      name: "spindle",
      version,
      protocols,
      registrations: McpServer.toolSource({ list, call }).pipe(Layer.provide(handshake)),
      onStdinEnd: "interrupt",
    }).pipe(
      Layer.launch,
      Effect.provideService(Stdio.Stdio, transport),
      Effect.mapError(() => "Cannot start the MCP stdio server."),
    )
  })
