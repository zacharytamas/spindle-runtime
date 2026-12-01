import { defineAgent } from "@standardagents/spec"

// M3a-3 lane 9. Side A queues its own message with a PNG, side B sees it, and side A's third turn sees it again.
export default defineAgent({
  name: "vision_pair",
  maxSessionTurns: 3,
  sideA: { prompt: "vision_pair_a" },
  sideB: { prompt: "vision_pair_b" },
})
