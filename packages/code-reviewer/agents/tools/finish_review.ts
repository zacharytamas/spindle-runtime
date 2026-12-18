import { defineTool } from "@standardagents/spec"
import { conclude, conclusion } from "#code-reviewer/conclude.ts"
import * as git from "#code-reviewer/git.ts"
import {
  checkFindings,
  guarded,
  load,
  open,
  recordAnswers,
  RefusedError,
  snapshotKind,
} from "#code-reviewer/workflow.ts"

// Spindle refuses a final result over 1 MiB, after the session has already stopped. Stay well below it.
const MAX_RESULT_BYTES = 512 * 1024

const finishReview = defineTool({
  description:
    "Deliver the final review. Resolve every preliminary finding: keep it, revise it, or withdraw it. Withdraw, downgrade or reclassify a defect only on evidence you verified, never on an answer; when the host or operator accepts a defect's risk, keep it and cite the answer. A host_claim or operator_claim must cite the answerId of an answered question whose affects lists that finding. approve allows only low findings, approve_with_comments medium or low, and request_changes needs at least one finding. A clean change gets an approve verdict and a one or two sentence summary.",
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
    const { target, head, store, filtered } = review.snapshot
    const kind = snapshotKind(target)
    // Files edited since the snapshot. The review covers the snapshot, so the host must know what it did not see.
    const changedSince = kind === undefined ? [] : git.drift(repo, kind, { tree: head, excluded: filtered })
    const withheldReasons = review.snapshot.withheld ?? {}
    const withheld = Object.keys(withheldReasons)
      .toSorted()
      .map((file) => ({ path: file, reason: withheldReasons[file] ?? "" }))
    const result = JSON.stringify({ ...concluded, reviewed: { ...concluded.reviewed, changedSince, withheld } })
    const bytes = new TextEncoder().encode(result).length
    if (bytes > MAX_RESULT_BYTES) {
      throw new RefusedError(`The review is ${bytes} bytes. Shorten it below ${MAX_RESULT_BYTES}.`)
    }
    await state.stopSession({ result })
    if (store !== undefined) {
      git.removeSnapshot(store)
    }
    return "Delivered."
  }),
})

export default finishReview
