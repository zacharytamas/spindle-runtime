import type { ThreadState, ToolResult } from "@standardagents/spec"
import { endIncomplete } from "#code-reviewer/delivery.ts"
import * as git from "#code-reviewer/git.ts"
import { withGitBudget } from "#code-reviewer/subprocess.ts"
import { load, refuse, RefusedError, success } from "#code-reviewer/workflow.ts"

// Model steps the reviewer may take before each time it hands back to the host.
export const MAX_STEPS = 80
// The last of them only record and deliver, with room to correct a refused call.
const DELIVERY_STEPS = 8

const stepsTaken = (state: ThreadState) => state.execution?.sideAStepCount ?? 0

// Spindle ends a turn at its step limit without a result, which would lose the review. Deliver what there is first.
const endAtLimit = async (state: ThreadState) => {
  if (stepsTaken(state) >= MAX_STEPS && state.execution?.stopped === false) {
    await endIncomplete(state, await load(state), "The reviewer used all its steps before it finished.")
  }
}

// Every tool body except ask_host runs through here, so expected refusals reach the model as retryable errors.
export const guarded =
  <A>(run: (state: ThreadState, args: A) => Promise<string>) =>
  async (state: ThreadState, args: A): Promise<ToolResult> => {
    const attempt = async () => {
      try {
        return success(await run(state, args))
      } catch (error) {
        if (error instanceof RefusedError || error instanceof git.GitError) {
          return refuse(error.message)
        }
        throw error
      }
    }
    try {
      return await withGitBudget(state.execution?.abortSignal, async () => {
        const result = await attempt()
        await endAtLimit(state)
        return result
      })
    } finally {
      git.closeAll()
    }
  }

// For the tools that only look at the repository. They stop working in the steps kept for delivery.
export const investigating = <A>(run: (state: ThreadState, args: A) => Promise<string>) =>
  guarded<A>(async (state, args) => {
    const left = MAX_STEPS - stepsTaken(state)
    if (left < DELIVERY_STEPS) {
      throw new RefusedError(
        `${left} steps are left, and they are kept for delivering the review. Work from what you have read. If you have not called record_assessment, call it now and list each changed file you did not finish in skipped. Otherwise deliver with ask_host or finish_review.`,
      )
    }
    return await run(state, args)
  })
