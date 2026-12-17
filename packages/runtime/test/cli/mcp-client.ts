import { Effect } from "effect"
import type { Session } from "#runtime/test/cli/chat-process.ts"
import { linesOf, until } from "#runtime/test/cli/processes.ts"

export const mcpClient = (child: Session) => {
  const send = (method: string, params: unknown, id?: number) =>
    child.type(`${JSON.stringify({ jsonrpc: "2.0", method, id, params })}\n`)
  const call = (id: number, name: string, args: unknown) => send("tools/call", { name, arguments: args }, id)
  const response = (id: number) =>
    Effect.gen(function* () {
      const read = () =>
        linesOf(child.out())
          .map((line) => JSON.parse(line))
          .find((row) => row.id === id)
      yield* until(
        `response ${id}`,
        Effect.sync(() => read() !== undefined),
      )
      return read()
    })
  const initialize = Effect.gen(function* () {
    yield* send(
      "initialize",
      { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      1,
    )
    const initialized = yield* response(1)
    yield* send("notifications/initialized", {})
    return initialized
  })
  return { send, call, response, initialize }
}
