import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import type { Question } from "#code-reviewer/review.ts"
import { load, save, success } from "#code-reviewer/workflow.ts"

const LABEL = {
  host: "For you, the implementing agent. Answer from your own work. If you do not know, answer 'unknown:' and why.",
  operator:
    "For the human operator. Ask them and relay their words, prefixed with 'Operator:'. If you cannot reach them, answer 'unavailable'. If they do not know, answer 'Operator: unknown:' and why. Do not answer for them.",
}

// The stop tool takes nothing and cannot fail. Questions were validated when they were staged, so a premature call
// ends the review with an honest incomplete result instead of losing the conversation.
const askHost = defineTool({
  description: "Send the staged questions to the host and wait for the answers. Takes no arguments.",
  args: z.object({}),
  execute: async (state) => {
    const review = await load(state)
    const round = review?.rounds.at(-1)
    if (!review?.assessment || !round || round.asked) {
      await state.stopSession({
        result: JSON.stringify({ status: "incomplete", reason: "ask_host was called with no staged questions." }),
      })
      return success("No staged questions. The review ended incomplete.")
    }
    await save(state, { ...review, rounds: [...review.rounds.slice(0, -1), { ...round, asked: true }] })
    const turn = {
      progress: `Reviewed ${review.snapshot.files.length} files at ${review.snapshot.head.slice(0, 12)}. ${round.questions.length} questions.`,
      questions: round.questions.map((item: Question) => ({
        id: item.id,
        prompt: `[${LABEL[item.audience]}]\n${item.prompt}`,
      })),
    }
    return success(JSON.stringify({ turn }))
  },
})

export default askHost
