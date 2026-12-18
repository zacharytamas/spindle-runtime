import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "code_reviewer",
  toolDescription:
    "Have an independent reviewer examine one commit in this repository (HEAD by default). It reads the code on its own, may ask you (and, through you, the user) a few questions about intent, then returns a structured review with located findings and a verdict. Commit the change first. Pass only the commit; do not explain the change up front.",
  sideA: {
    prompt: "code_reviewer",
    stopOnResponse: false,
    stopTool: "ask_host",
    stopToolResponseProperty: "turn",
    maxSteps: 80,
  },
  sideB: { human: true },
})
