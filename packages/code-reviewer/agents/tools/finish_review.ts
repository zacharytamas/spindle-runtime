import { defineTool } from "@standardagents/spec"
import { conclude, conclusion } from "#code-reviewer/conclude.ts"
import { changedSince, deliver, MAX_RESULT_BYTES } from "#code-reviewer/delivery.ts"
import { reviewedOf } from "#code-reviewer/result.ts"
import { checkFindings, guarded, load, open, recordAnswers, RefusedError } from "#code-reviewer/workflow.ts"

const finishReview = defineTool({
  description:
    "Deliver the final review. Resolve every preliminary finding: keep it, revise it, or withdraw it. Withdraw, downgrade or reclassify a defect only on evidence you verified, never on an answer; when the host or operator accepts a defect's risk, keep it and cite the answer. A host_claim or operator_claim must cite the answerId of an answered question whose affects lists that finding. approve allows only low findings, approve_with_comments medium or low, and request_changes needs at least one finding. approve and approve_with_comments need every readable change read in full with read_diff before the assessment; otherwise use request_changes with a finding or inconclusive. A clean change gets an approve verdict and a one or two sentence summary.",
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
    const changed = changedSince(review, repo)
    const result = JSON.stringify({ ...concluded, reviewed: { ...reviewedOf(review), changedSince: changed } })
    const bytes = new TextEncoder().encode(result).length
    if (bytes > MAX_RESULT_BYTES) {
      throw new RefusedError(`The review is ${bytes} bytes. Shorten it below ${MAX_RESULT_BYTES}.`)
    }
    await deliver(state, review, result)
    return "Delivered."
  }),
})

export default finishReview
