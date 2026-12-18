import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { MAX_ROUNDS, question } from "#code-reviewer/review.ts"
import { guarded, load, recordAnswers, RefusedError, save, settings, stage } from "#code-reviewer/workflow.ts"

const followUp = defineTool({
  description: `Stage follow-up questions after reading answers, when an answer raised something that could still change a finding. At most ${MAX_ROUNDS} rounds in total. Then call ask_host.`,
  args: z.object({ questions: z.array(question).min(1) }),
  execute: guarded(async (state, { questions }) => {
    const current = await load(state)
    if (!current?.assessment) {
      throw new RefusedError("Record your assessment first.")
    }
    const review = await recordAnswers(state, current)
    const last = review.rounds.at(-1)
    if (!last?.answers) {
      throw new RefusedError(
        "There are no answered questions to follow up on. Use record_assessment for the first round.",
      )
    }
    if (review.rounds.length >= MAX_ROUNDS) {
      throw new RefusedError("No more rounds. Finish the review and list what stays uncertain.")
    }
    const round = stage(current.assessment.findings, questions, settings(state).interview)
    const offset = review.rounds.reduce((sum, item) => sum + item.questions.length, 0)
    const renumbered = round.questions.map((item, index) => ({ ...item, id: `${item.audience}-${offset + index + 1}` }))
    await save(state, { ...review, rounds: [...review.rounds, { questions: renumbered, asked: false }] })
    return "Staged. Call ask_host."
  }),
})

export default followUp
