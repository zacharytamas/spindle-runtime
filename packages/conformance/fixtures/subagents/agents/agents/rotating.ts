import { defineAgent } from "@standardagents/spec"
// The first process parks after its draft. The second completes turn two with a textless pass.
export default defineAgent({
  name: "rotating",
  hooks: ["keeper_init"],
  maxSessionTurns: 2,
  sideA: { prompt: "drafter", stopOnResponse: true, stopTool: "pass" },
  sideB: { human: true },
})
