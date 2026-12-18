import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { deliver, endIncomplete } from "#code-reviewer/delivery.ts"
import * as git from "#code-reviewer/git.ts"
import type { Question, Review } from "#code-reviewer/review.ts"
import { load, recordAnswers, save, success } from "#code-reviewer/workflow.ts"

const LABEL = {
  host: "For you, the implementing agent. Answer from your own work. If you do not know, answer 'unknown:' and why.",
  operator:
    "For the human operator. Ask them and relay their words, prefixed with 'Operator:'. If you cannot reach them, answer 'unavailable'. If they do not know, answer 'Operator: unknown:' and why. Do not answer for them.",
}

const NO_QUESTIONS = "ask_host was called with no staged questions."
const FAILED = "ask_host failed unexpectedly."

// The stop tool takes nothing and cannot fail. Questions were validated when they were staged, so a premature call
// ends the review with an honest incomplete result instead of losing the conversation.
const askHost = defineTool({
  description: "Send the staged questions to the host and wait for the answers. Takes no arguments.",
  args: z.object({}),
  execute: async (state) => {
    let review: Review | undefined
    try {
      review = await load(state)
      const round = review?.rounds.at(-1)
      if (!review?.assessment || !round || round.asked) {
        if (review?.assessment) {
          review = await recordAnswers(state, review)
        }
        await endIncomplete(state, review, NO_QUESTIONS)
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
    } catch {
      // The tool must not throw: an unexpected error still ends the review with a minimal result when possible.
      try {
        await deliver(state, review, JSON.stringify({ status: "incomplete", reason: FAILED }))
      } catch {
        // A failed stop keeps the snapshot for a later retry; the tool still returns instead of throwing.
      }
      return success("The review ended incomplete.")
    } finally {
      git.closeAll()
    }
  },
})

export default askHost
