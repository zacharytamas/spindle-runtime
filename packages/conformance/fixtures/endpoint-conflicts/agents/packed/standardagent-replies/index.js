import { threadEndpoints as valid } from "../../../../endpoints/agents/packed/standardagent-replies/index.js"

export * from "../../../../endpoints/agents/packed/standardagent-replies/index.js"

export const threadEndpoints = {
  ...valid,
  ...Object.fromEntries(
    ["messages", "messages/x", "fs", "fs/x", "stop", "stream"].map((path) => [
      `${path}.put`,
      async () => () => new Response("reserved"),
    ]),
  ),
}
