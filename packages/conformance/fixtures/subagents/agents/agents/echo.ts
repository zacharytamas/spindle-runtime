import { defineAgent } from "@standardagents/spec"

// A child whose side B handler replies in the user role, which is neither the lead's model role nor a prompt's.
export default defineAgent({
  name: "echo",
  sideA: { prompt: "echo" },
  sideB: { handler: "echo_reply" },
  toolDescription: "Runs echo",
  maxSessionTurns: 2,
})
