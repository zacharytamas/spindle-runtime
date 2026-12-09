import { defineController } from "@standardagents/spec"

export const __meta = { packageId: "replies", version: "1.0.0", entryAgents: [], packedAt: 0 }
export const agents = {}
export const tools = {}
export const handlers = {}
export const hooks = {}
export const prompts = {}
export const models = {}
export const threadEndpoints = {
  "packed/[form].get": async () =>
    defineController(
      async ({ req, caller, url, params, env, agentNames, promptNames, modelNames, handlerNames }) => {
        switch (params.form) {
          case "context": {
            return {
              url: url.href,
              request: req.url,
              caller,
              params,
              id: env.threadId,
              state: env.state.threadId,
              execution: env.state.execution,
              agentNames,
              promptNames,
              modelNames,
              handlerNames,
            }
          }
          case "response": {
            return new Response("own", { status: 409, headers: { "x-owner": "package" } })
          }
          case "text": {
            return "café"
          }
          case "stream": {
            return new ReadableStream({
              start(c) {
                c.enqueue(new Uint8Array([0, 255]))
                c.close()
              },
            })
          }
          case "null": {
            return null
          }
          case "void": {
            return
          }
          case "object": {
            return { answer: 42 }
          }
          case "cycle": {
            const value = {}
            value.self = value
            return value
          }
          // M4-4 fix round 1, F4: the controller's own package resolves the names it schedules, on its thread or a child.
          case "schedule": {
            const child = url.searchParams.get("child")
            const target = child === null ? env.state : await env.state.getChildThread(child)
            const call = (name) =>
              target.scheduleEffect(name, { key: crypto.randomUUID() }, 100_000).then(
                () => "scheduled",
                (error) => error._tag,
              )
            return { local: await call("alarm"), qualified: await call("replies/alarm") }
          }
          default: {
            break
          }
        }
      },
      { access: "public" },
    ),
}

export const effects = {
  alarm: async () => (await import("../../effects/alarm.ts")).default,
}
