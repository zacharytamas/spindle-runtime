import { defineTool } from "@standardagents/spec"

export default defineTool({ description: "pass", execute: async () => ({ status: "success", result: "ok" }) })
