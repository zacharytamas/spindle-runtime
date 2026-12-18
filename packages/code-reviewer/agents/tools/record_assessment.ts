import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { uncovered, unreadList } from "#code-reviewer/coverage.ts"
import { finding, question } from "#code-reviewer/review.ts"
import type { Finding } from "#code-reviewer/review.ts"
import { unloaded } from "#code-reviewer/settings.ts"
import { checkFindings, ensureReview, guarded, RefusedError, save, settings, stage } from "#code-reviewer/workflow.ts"

const recordAssessment = defineTool({
  description:
    "Record your independent assessment before asking anything. Review coverage comes only from read_diff; read_file and search_code do not count as reading a change. Every changed readable file must be read in full with read_diff or listed in skipped with a nonblank reason; a partial read must be listed in skipped. Approving needs full coverage. Questions go to the implementing agent, which may relay operator questions to the human. Ask only when an answer could change a finding or the verdict; ask nothing when you have what you need. This record cannot be changed later.",
  args: z.object({
    summary: z.string().min(1).describe("What the change does, as you observed it"),
    findings: z.array(finding),
    skipped: z
      .array(z.object({ path: z.string(), reason: z.string().regex(/\S/u).describe("Why this file was not read") }))
      .optional(),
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
    const { snapshot } = review
    const skipped = args.skipped ?? []
    const problems: string[] = []
    const skippedPaths = new Set<string>()
    for (const item of skipped) {
      if (skippedPaths.has(item.path)) {
        problems.push(`${item.path} is skipped more than once.`)
        continue
      }
      skippedPaths.add(item.path)
      if (snapshot.withheld.some((file) => file.path === item.path)) {
        problems.push(`${item.path} is already withheld, nothing to skip.`)
      } else if (!snapshot.files.includes(item.path) && !Object.hasOwn(snapshot.filtered, item.path)) {
        problems.push(`${item.path} is not a changed file or a filtered file, so it cannot be skipped.`)
      }
    }
    const missing = uncovered(snapshot, review.coverage).filter((file) => !skippedPaths.has(file))
    if (missing.length > 0) {
      problems.push(
        `Read these changed files in full with read_diff, or list them in skipped with a reason:\n${unreadList(review.coverage, missing).join("\n")}`,
      )
    }
    if (problems.length > 0) {
      throw new RefusedError(problems.join("\n"))
    }
    checkFindings(repo, snapshot, args.findings)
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
