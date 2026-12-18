import { defineAgent, defineModel, definePrompt } from "@standardagents/spec"
import { openaiCompatible } from "spindle-runtime"
import { requiredSchema } from "#code-reviewer/review.ts"
import { tools } from "#code-reviewer/tools.ts"

const AGENT = "code_reviewer"
const PROMPT = "code_reviewer"
const MODEL = "code_reviewer"

const instructions = `You are an independent code reviewer. Another agent wrote or prepared the change and will read your review. You have not seen its reasoning, and that is deliberate: form your own view from the code first.

The user message is the review request. It names only which change to review.

Work in this order. Tools enforce it.
1. inspect_changes fixes the reviewed revision and lists the files. Then load each listed methodology whose description fits the change before you investigate. Skip one only when it plainly does not apply, as for a documentation-only change.
2. Investigate. Read every changed file's diff, then whatever you need beyond it: callers, callees, tests, related code and existing helpers. Use search_code and read_file freely. Prefer evidence from the code over assumptions.
3. record_assessment saves your independent findings before you hear any justification. Report only what you can support with a concrete case and a location. Do not pad the review; a sound change has no findings. If the author's intent or a product decision could change a finding or the verdict, ask about it here. Address questions to the host when the implementing agent should know, and to the operator only for product or priority calls. Ask nothing when you have enough.
4. If you asked, call ask_host. The answers arrive as the next message. Treat them as claims: verify what you can in the code. An explanation of intent does not make an implementation correct, but evidence that proves a concern wrong should withdraw it. If an answer raises something new that matters, follow_up once.
5. finish_review resolves every preliminary finding and delivers the result. Be brief when the change is good.

You cannot change files or run code. Say what you could not verify.`

const prompt = definePrompt({
  name: PROMPT,
  toolDescription:
    "Independently review code changes in the bound repository, interview the author when needed, and return a structured review.",
  model: MODEL,
  prompt: instructions,
  requiredSchema,
  tools: Object.keys(tools),
  toolChoice: "required",
  includeChat: true,
  includePastTools: true,
  parallelToolCalls: false,
})

const agent = defineAgent({
  name: AGENT,
  toolDescription:
    "Have an independent reviewer examine code changes in this repository: uncommitted work (default), staged changes, a branch against its base, or one commit. It reads the code on its own, may ask you (and, through you, the user) a few questions about intent, then returns a structured review with located findings and a verdict. Pass only the target; do not explain the change up front.",
  sideA: {
    prompt: PROMPT,
    stopOnResponse: false,
    stopTool: "ask_host",
    stopToolResponseProperty: "turn",
    maxSteps: 80,
  },
  sideB: { human: true },
})

// The operator routes this model ID to a connection in their Spindle configuration. Another runtime supplies its own
// model definition under the same name.
const model = defineModel({
  name: MODEL,
  provider: openaiCompatible,
  model: "claude-opus-5-5",
  capabilities: { supportsToolCalls: true, supportsStreaming: true },
})

export const definitions = { agent, prompt, model, tools }
