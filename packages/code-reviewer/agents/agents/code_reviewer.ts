import { defineAgent } from "@standardagents/spec"
import { MAX_STEPS } from "#code-reviewer/steps.ts"

export default defineAgent({
  name: "code_reviewer",
  toolDescription:
    'Have an independent reviewer examine changes in this repository. With no arguments it reviews your uncommitted work (everything git add -A would record), or HEAD when nothing is uncommitted; there is no need to commit or stage first. Pass {"changes":"staged"} for only the staged changes, {"commit":"…"} for one commit, or {"base":"origin/main"} for the commits since that branch\'s merge base with HEAD plus all uncommitted work. It reads the code on its own, may ask you (and, through you, the user) a few questions about intent, then returns a structured review with located findings and a verdict. Pass only the target; do not explain the change up front.',
  sideA: {
    prompt: "code_reviewer",
    stopOnResponse: false,
    stopTool: "ask_host",
    stopToolResponseProperty: "turn",
    // One spare: a call whose arguments fail their schema never reaches a tool, so it cannot deliver on the last step.
    maxSteps: MAX_STEPS + 1,
  },
  sideB: { human: true },
})
