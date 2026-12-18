import { defineTool } from "@standardagents/spec"
import { conclude, conclusion } from "#code-reviewer/conclude.ts"
import { checkFindings, guarded, load, open, recordAnswers, RefusedError } from "#code-reviewer/workflow.ts"

// Spindle refuses a final result over 1 MiB, after the session has already stopped. Stay well below it.
const MAX_RESULT_BYTES = 512 * 1024

const finishReview = defineTool({
  description:
    "Deliver the final review. Resolve every preliminary finding: keep it, revise it, or withdraw it. Withdraw a defect only on evidence you verified, not on an explanation alone. A clean change gets an approve verdict and a one or two sentence summary.",
  args: conclusion,
  execute: guarded(async (state, args) => {
    const current = await load(state)
    if (!current?.assessment) {
      throw new RefusedError("Record your independent assessment with record_assessment first.")
    }
    const review = await recordAnswers(state, current)
    const pending = review.rounds.at(-1)
    if (pending && !pending.answers) {
      throw new RefusedError(
        pending.asked ? "The host has not answered yet." : "Questions are staged but unsent. Call ask_host.",
      )
    }
    const repo = open(review)
    const concluded = conclude(review, args)
    if (typeof concluded === "string") {
      throw new RefusedError(concluded)
    }
    checkFindings(repo, review.snapshot, concluded.findings)
    const result = JSON.stringify(concluded)
    const bytes = new TextEncoder().encode(result).length
    if (bytes > MAX_RESULT_BYTES) {
      throw new RefusedError(`The review is ${bytes} bytes. Shorten it below ${MAX_RESULT_BYTES}.`)
    }
    await state.stopSession({ result })
    return "Delivered."
  }),
})

export default finishReview
