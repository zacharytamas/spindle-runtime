import type { ThreadState } from "@standardagents/spec"
import * as git from "#code-reviewer/git.ts"
import { fit, incompleteResult } from "#code-reviewer/result.ts"
import type { Review } from "#code-reviewer/review.ts"
import { open, recordAnswers, snapshotKind } from "#code-reviewer/workflow.ts"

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

const release = (review: Review | undefined) => {
  const store = review?.snapshot.store
  if (store === undefined) {
    return
  }
  try {
    git.removeSnapshot(store)
  } catch {
    // The one-week sweep in git.ts removes it later.
  }
}

export const deliver = async (state: ThreadState, review: Review | undefined, result: string) => {
  await state.stopSession({ result })
  release(review)
}

const prepare = async (state: ThreadState, review: Review | undefined, reason: string) => {
  let current = review
  if (current?.assessment) {
    try {
      current = await recordAnswers(state, current)
    } catch {
      // Keep the loaded review; its unanswered questions then show answer: null.
    }
  }
  let result: string
  try {
    const since = current === undefined ? null : changedSince(current)
    result = fit(incompleteResult(current, reason, since), MAX_RESULT_BYTES)
  } catch {
    result = JSON.stringify({ status: "incomplete", reason })
  }
  return { review: current, result }
}

export const endIncomplete = async (state: ThreadState, review: Review | undefined, reason: string) => {
  const { review: current, result } = await prepare(state, review, reason)
  await deliver(state, current, result)
}
