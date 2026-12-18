import type { ThreadState } from "@standardagents/spec"
import * as git from "#code-reviewer/git.ts"
import { fit, incompleteResult } from "#code-reviewer/result.ts"
import type { Review } from "#code-reviewer/review.ts"
import { open, snapshotKind } from "#code-reviewer/workflow.ts"

// Spindle refuses a final result over 1 MiB, after the session has already stopped. Stay well below it.
export const MAX_RESULT_BYTES = 512 * 1024

export const changedSince = (review: Review, repo?: git.Repo): string[] | null => {
  const { target, head, filtered } = review.snapshot
  const kind = snapshotKind(target)
  if (kind === undefined) {
    return []
  }
  try {
    const opened = repo ?? open(review)
    return git.drift(opened, kind, { tree: head, excluded: filtered })
  } catch {
    return null
  }
}

export const deliver = async (state: ThreadState, review: Review | undefined, result: string) => {
  await state.stopSession({ result })
  const store = review?.snapshot.store
  if (store !== undefined) {
    git.removeSnapshot(store)
  }
}

export const endIncomplete = async (state: ThreadState, review: Review | undefined, reason: string) => {
  let result: string
  try {
    const since = review === undefined ? null : changedSince(review)
    result = fit(incompleteResult(review, reason, since), MAX_RESULT_BYTES)
  } catch {
    result = JSON.stringify({ status: "incomplete", reason })
  }
  await deliver(state, review, result)
}
