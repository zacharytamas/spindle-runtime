import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { question } from "#code-reviewer/review.ts"
import { guarded } from "#code-reviewer/steps.ts"
import { load, recordAnswers, RefusedError, save, settings, stage } from "#code-reviewer/workflow.ts"

const followUp = defineTool({
  description:
    "Stage follow-up questions after reading answers, when an answer raised something that could still change a finding. inspect_changes says how many rounds this repository allows. Then call ask_host.",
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
    const round = stage(current.assessment.findings, review.rounds, questions, settings(state).policy.rounds)
    await save(state, { ...review, rounds: [...review.rounds, round] })
    return "Staged. Call ask_host."
  }),
})

export default followUp
