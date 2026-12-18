import { defineTool } from "@standardagents/spec"
import type { ThreadState, ToolResult } from "@standardagents/spec"
import { z } from "zod"
import { endIncomplete } from "#code-reviewer/delivery.ts"
import * as git from "#code-reviewer/git.ts"
import type { Question, Review } from "#code-reviewer/review.ts"
import { load, save, success } from "#code-reviewer/workflow.ts"

const LABEL = {
  host: "For you, the implementing agent. Answer from your own work. If you do not know, answer 'unknown:' and why.",
  operator:
    "For the human operator. Ask them and relay their words, prefixed with 'Operator:'. If you cannot reach them, answer 'unavailable'. If they do not know, answer 'Operator: unknown:' and why. Do not answer for them.",
}

// One stop attempt. Calling the stop tool ends the turn even when the stop fails, so the host then gets no_result and
// nothing retries. The snapshot is kept, as for any failed delivery, and the week-old sweep removes it.
const end = async (state: ThreadState, review: Review | undefined, reason: string): Promise<ToolResult> => {
  try {
    await endIncomplete(state, review, reason)
    return success("The review ended incomplete.")
  } catch {
    return success("The result could not be delivered.")
  }
}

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
        return await end(state, review, "ask_host was called with no staged questions.")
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
      return await end(state, review, "ask_host could not send the staged questions.")
    } finally {
      try {
        git.closeAll()
      } catch {
        // The stop tool must not throw. Leftover directories are swept after an hour.
      }
    }
  },
})

export default askHost
