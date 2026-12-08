import type { Controller, ThreadState } from "@standardagents/spec"

// M4-3b fix round 2, F8: a controller that returns its direct tool's status the moment the tool settles.
const toolStatus: Controller = async ({ env }) => (await (env.state as ThreadState).invokeTool("stall", {})).status

export default toolStatus
