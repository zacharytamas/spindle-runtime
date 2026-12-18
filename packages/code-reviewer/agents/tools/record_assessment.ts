import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { finding, question } from "#code-reviewer/review.ts"
import type { Finding } from "#code-reviewer/review.ts"
import { unloaded } from "#code-reviewer/settings.ts"
import { checkFindings, ensureReview, guarded, RefusedError, save, settings, stage } from "#code-reviewer/workflow.ts"

const recordAssessment = defineTool({
  description:
    "Record your independent assessment before asking anything. Every changed file must be viewed (read_diff or read_file) or listed in skipped with a reason. Questions go to the implementing agent, which may relay operator questions to the human. Ask only when an answer could change a finding or the verdict; ask nothing when you have what you need. This record cannot be changed later.",
  args: z.object({
    summary: z.string().min(1).describe("What the change does, as you observed it"),
    findings: z.array(finding),
    skipped: z.array(z.object({ path: z.string(), reason: z.string().min(1) })).optional(),
    unverified: z.array(z.string()).optional().describe("Behavior you could not establish from the code"),
    questions: z.array(question).optional(),
  }),
  execute: guarded(async (state, args) => {
    const { review, repo } = await ensureReview(state)
    if (review.assessment) {
      throw new RefusedError("The assessment is already recorded. Continue with finish_review.")
    }
    const { policy } = settings(state)
    const pending = unloaded(policy, review.methodologies)
    if (pending.length > 0) {
      throw new RefusedError(
        `This repository requires these methodologies. Load them with load_methodology before recording the assessment: ${pending.join(", ")}`,
      )
    }
    const skipped = args.skipped ?? []
    const missing = review.snapshot.files.filter(
      (file) => !review.viewed.includes(file) && !skipped.some((item) => item.path === file),
    )
    if (missing.length > 0) {
      throw new RefusedError(`View these changed files or list them in skipped with a reason:\n${missing.join("\n")}`)
    }
    checkFindings(repo, review.snapshot, args.findings)
    const findings: Finding[] = args.findings.map((item, index) => ({
      ...item,
      id: `F${index + 1}`,
      origin: "independent",
    }))
    const questions = args.questions ?? []
    const round = questions.length === 0 ? [] : [stage(findings, [], questions, policy.rounds)]
    await save(state, {
      ...review,
      assessment: { summary: args.summary, findings, skipped, unverified: args.unverified ?? [] },
      rounds: round,
    })
    const ids = findings.map((item) => `${item.id} ${item.title}`)
    const next = questions.length === 0 ? "Call finish_review." : "Call ask_host to send the questions."
    return `Recorded ${findings.length} findings${ids.length ? `:\n${ids.join("\n")}` : "."}\n${next}`
  }),
})

export default recordAssessment
