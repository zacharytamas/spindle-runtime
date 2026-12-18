import { z } from "zod"
import { BLOCKING, finding, resolution, verdict } from "#code-reviewer/review.ts"
import type { Finding, Review, Severity } from "#code-reviewer/review.ts"

export const conclusion = z.object({
  verdict,
  summary: z.string().min(1).max(1200),
  resolutions: z.array(resolution).describe("One entry for every preliminary finding"),
  added: z.array(finding).optional().describe("New findings since the assessment"),
  uncertainties: z
    .array(z.string())
    .optional()
    .describe("What stays unverified or unresolved. Replaces the list recorded with the assessment."),
})
export type Conclusion = z.infer<typeof conclusion>

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 }
// The host's answers are repeated in the result for the operator. A long one is cut, not dropped.
const MAX_ANSWER_CHARS = 4000

// Reconcile the preliminary findings with the final decisions. Returns the problems to fix as one message, or the
// result. A finding the model forgets to resolve is refused rather than dropped or kept silently.
export const conclude = (review: Review, args: Conclusion) => {
  const preliminary = review.assessment?.findings ?? []
  const decided = new Map(args.resolutions.map((item) => [item.id, item]))
  const unresolved = preliminary.filter((item) => !decided.has(item.id)).map((item) => item.id)
  const unknown = [...decided.keys()].filter((id) => !preliminary.some((item) => item.id === id))
  const unrevised = args.resolutions
    .filter((item) => item.disposition === "revised" && !item.revised)
    .map((item) => item.id)
  const stray = args.resolutions.filter((item) => item.disposition !== "revised" && item.revised).map((item) => item.id)
  // A claim can only come from an answer that was actually given.
  const answered = new Set(
    review.rounds.flatMap((round) =>
      round.questions.filter((item) => round.answers?.[item.id] !== undefined).map((item) => `${item.audience}_claim`),
    ),
  )
  const unclaimed = args.resolutions
    .filter((item) => item.basis !== "evidence" && !answered.has(item.basis))
    .map((item) => item.id)
  const problems = [
    unresolved.length > 0 ? `Resolve these findings: ${unresolved.join(", ")}` : "",
    unknown.length > 0 ? `Unknown finding ids: ${unknown.join(", ")}` : "",
    unrevised.length > 0 ? `Give the revised finding for: ${unrevised.join(", ")}` : "",
    stray.length > 0 ? `Only a revised resolution may carry a revised finding: ${stray.join(", ")}` : "",
    unclaimed.length > 0
      ? `No answer from that audience supports the claimed basis of: ${unclaimed.join(", ")}. Use evidence or ask.`
      : "",
    args.resolutions.length > decided.size ? "Resolve each finding exactly once." : "",
  ].filter(Boolean)
  if (problems.length > 0) {
    return problems.join("\n")
  }
  const kept = preliminary.flatMap((item): Finding[] => {
    const decision = decided.get(item.id)
    if (decision?.disposition === "withdrawn") {
      return []
    }
    return [decision?.revised ? { ...decision.revised, id: item.id, origin: item.origin } : item]
  })
  // Only an answered question can have revealed a finding. Without one, a late finding is still the reviewer's own.
  const origin = review.rounds.some((round) => round.answers) ? "interview" : "independent"
  const added = (args.added ?? []).map((item, index): Finding => ({ ...item, id: `N${index + 1}`, origin }))
  const findings = [...kept, ...added].toSorted((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
  if (args.verdict.startsWith("approve") && findings.some((item) => BLOCKING.has(item.severity))) {
    return "A critical or high finding stands. Use request_changes, or withdraw it on verified evidence."
  }
  const { snapshot, assessment } = review
  return {
    status: "complete" as const,
    verdict: args.verdict,
    summary: args.summary,
    findings,
    resolved: args.resolutions
      .filter((item) => item.disposition !== "kept")
      .map(({ id, disposition, basis, reason }) => ({
        id,
        title: preliminary.find((item) => item.id === id)?.title ?? id,
        disposition,
        basis,
        reason,
      })),
    uncertainties: args.uncertainties ?? assessment?.unverified ?? [],
    interview: review.rounds.flatMap((round) =>
      round.questions.map((item) => ({
        id: item.id,
        audience: item.audience,
        question: item.prompt,
        answer: round.answers?.[item.id]?.slice(0, MAX_ANSWER_CHARS) ?? null,
      })),
    ),
    reviewed: {
      target: snapshot.target,
      base: snapshot.base,
      head: snapshot.head,
      files: snapshot.files.length,
      // Files a filter driver rewrites were never in the reviewed tree, so the caller learns about them here even when
      // the reviewer did not mention them.
      skipped: [
        ...(assessment?.skipped ?? []),
        ...Object.keys(snapshot.filtered)
          .toSorted()
          .filter((file) => !assessment?.skipped.some((item) => item.path === file))
          .map((file) => ({
            path: file,
            reason:
              "A filter driver may rewrite it. The reviewer cannot verify its working copy without running the filter.",
          })),
      ],
      methodologies: review.methodologies,
    },
  }
}
