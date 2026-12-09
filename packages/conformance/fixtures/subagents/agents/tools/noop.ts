import { defineTool } from "@standardagents/spec"

export default defineTool({ description: "noop", execute: async () => ({ status: "success", result: "ok" }) })
