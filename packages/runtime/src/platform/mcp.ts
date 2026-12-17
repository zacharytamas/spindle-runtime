import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
  CallToolRequestSchema,
  ErrorCode,
  InitializedNotificationSchema,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js"
import { Effect, FiberSet, Option, Semaphore } from "effect"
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
import type { JsonObject } from "#runtime/store/json.ts"

interface Options {
  readonly tools: ReadonlyMap<string, ToolRegistration>
  readonly routes: Routes
  readonly workspace: WorkspaceBinding
  readonly version: string
  readonly sessions?: Sessions
  readonly timeoutMs: number
}

// Share a process limit across concurrent lists and calls. Waiting for a slot counts against the request.
const workerLimit = 4

type Call = (payload: JsonObject, deadline: bigint) => Effect.Effect<InvocationResult | InteractiveResult>

const reply = (result: InvocationResult | InteractiveResult) => {
  if (result.ok && "response" in result) {
    return {
      structuredContent: result.response,
      content: [{ type: "text" as const, text: JSON.stringify(result.response) }],
    }
  }
  const text = result.ok ? result.text : `${result.code}: ${result.message}`
  return { content: [{ type: "text" as const, text }], ...(!result.ok && { isError: true }) }
}

const connect = (server: Server) =>
  Effect.gen(function* () {
    const closed = Promise.withResolvers<undefined>()
    const finish = () => closed.resolve(undefined)
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- The SDK exposes a single callback, not an EventTarget.
    server.onclose = finish
    // The SDK transport reads data but does not close itself on EOF.
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.stdin.once("end", finish)
        process.stdin.once("close", finish)
        process.stdin.on("error", finish)
        process.stdout.on("error", finish)
      }),
      () =>
        Effect.promise(async () => {
          await server.close()
          process.stdin.off("end", finish)
          process.stdin.off("close", finish)
          process.stdin.off("error", finish)
          process.stdout.off("error", finish)
        }),
    )
    yield* Effect.tryPromise({
      try: () => server.connect(new StdioServerTransport()),
      catch: () => "Cannot start the MCP stdio server.",
    })
    yield* Effect.promise(() => closed.promise)
  })

export const runStdioServer = ({ tools, routes, workspace, timeoutMs, version, sessions }: Options) =>
  Effect.gen(function* () {
    const routeEntries = [...routes]
    const interactive = yield* interactiveTools(tools, sessions, workspace, routeEntries)
    const server = new Server({ name: "spindle", version }, { capabilities: { tools: {} } })
    let ready = false
    server.setNotificationHandler(InitializedNotificationSchema, () => {
      ready = server.getClientVersion() !== undefined
    })
    const checkReady = () => {
      if (!ready) {
        throw new McpError(ErrorCode.InvalidRequest, "Initialize the MCP session before using tools.")
      }
    }
    const slots = yield* Semaphore.make(workerLimit)
    // Close the SDK connection before the fiber set. The SDK aborts each request, then the
    // scope waits for every worker to be reaped, even if the client has stopped reading.
    const run = yield* FiberSet.makeRuntimePromise()
    const list = withinMillis(timeoutMs, (deadline) =>
      Effect.forEach(
        tools,
        ([alias, tool]) =>
          Effect.map(slots.withPermits(1)(runDescribeWorker({ alias, tool }, deadline)), (result) => ({
            alias,
            result,
          })),
        { concurrency: workerLimit },
      ),
    )
    server.setRequestHandler(ListToolsRequestSchema, async (_, { signal }) => {
      checkReady()
      const result = await run(list, { signal })
      if (Option.isNone(result)) {
        throw new McpError(ErrorCode.InternalError, "Tool discovery timed out.")
      }
      const descriptions = result.value.map(({ alias, result: item }) => {
        if ("ok" in item) {
          throw new McpError(
            ErrorCode.InternalError,
            `Cannot publish tool. Run spindle tools describe ${alias} for details.`,
          )
        }
        return interactive ? interactive.describe(item) : item
      })
      if (interactive) {
        descriptions.push(interactive.answer)
      }
      return { tools: descriptions.toSorted((a, b) => (a.name < b.name ? -1 : 1)) }
    })
    const resolveCall = (alias: string): Call => {
      const tool = tools.get(alias)
      if (interactive && (alias === interactive.answer.name || tool?.completion === "interactive")) {
        return (payload, deadline) => interactive.call(alias, payload, deadline)
      }
      if (!tool) {
        throw new McpError(ErrorCode.InvalidParams, "Unknown tool. List tools to see registered names.")
      }
      return (payload, deadline) => runInvokeWorker({ alias, tool, workspace, payload, routes: routeEntries }, deadline)
    }
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      checkReady()
      const call = resolveCall(params.name)
      const result = await run(
        withinMillis(timeoutMs, (deadline) => {
          const snapshot = snapshotObject(params.arguments ?? {})
          if (!snapshot) {
            return Effect.succeed(failure("invalid_input", objectInputError))
          }
          return slots.withPermits(1)(call(snapshot.input, deadline))
        }),
        { signal },
      )
      return reply(Option.getOrElse(result, () => failure("timeout")))
    })
    yield* connect(server)
  }).pipe(Effect.scoped)
