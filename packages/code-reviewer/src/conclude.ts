import { z } from "zod"
import { approvalGap, report } from "#code-reviewer/coverage.ts"
import { finding, resolution, verdict } from "#code-reviewer/review.ts"
import type { Finding, Question, Resolution, Review, Severity, Verdict } from "#code-reviewer/review.ts"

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

// Lower is worse.
const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 }
// The host's answers are repeated in the result for the operator. A long one is cut, not dropped.
const MAX_ANSWER_CHARS = 4000
// The host relays the operator's words after "Operator:", and answers "unavailable" when it cannot reach them, and
// "unknown:" with a reason when nobody knows (ask_host tells it so). The keyword is a non-answer when it stands alone,
// carries punctuation ("Unknown?", "unknown/unsure"), or is followed by a spaced dash or colon. Followed by a space and
// anything else it opens a sentence ("Unknown `foo` keys are rejected"). Wording cannot tell "Unknown at this time"
// from that, so the label's convention, not this pattern, is what makes a non-answer recognizable.
const UNUSABLE = /^\s*(?:operator\s*:\s*)?(?:(?:unknown|unavailable)(?:\s*|[^\s\p{L}\p{N}_].*|\s+[-–—:].*))?$/isu

// What each verdict allows to stand. Every finding counts, added ones included. An approval also needs full coverage.
const VERDICT_RULES: Record<Verdict, (findings: readonly Finding[], review: Review) => string | undefined> = {
  approve: (findings, review) => {
    const gap = approvalGap(review.snapshot, review.coverage)
    if (gap !== undefined) {
      return gap
    }
    return findings.some((item) => item.severity !== "low")
      ? "approve allows only low findings. Use approve_with_comments or request_changes."
      : undefined
  },
  approve_with_comments: (findings, review) => {
    const gap = approvalGap(review.snapshot, review.coverage)
    if (gap !== undefined) {
      return gap
    }
    return findings.some((item) => SEVERITY_RANK[item.severity] < SEVERITY_RANK.medium)
      ? "approve_with_comments allows only medium or low findings. A critical or high finding stands: use request_changes, or withdraw it on verified evidence."
      : undefined
  },
  request_changes: (findings) =>
    findings.length === 0
      ? "request_changes needs a finding that stands. Use an approval verdict the coverage allows, or inconclusive."
      : undefined,
  inconclusive: () => undefined,
}

// A defect is gone or milder when it is withdrawn, its severity drops, or it is recast as another category.
const softens = (before: Finding, item: Resolution) =>
  item.disposition === "withdrawn" ||
  (item.revised !== undefined &&
    (item.revised.category !== before.category ||
      SEVERITY_RANK[item.revised.severity] > SEVERITY_RANK[before.severity]))

// Why a claim cannot carry this resolution, or undefined when the cited answer supports it.
const claimProblem = (item: Resolution, before: Finding, asked: ReadonlyMap<string, Asked>) => {
  if (item.basis === "evidence") {
    return undefined
  }
  const audience = item.basis === "host_claim" ? "host" : "operator"
  const cited = asked.get(item.answerId)
  if (!cited) {
    return `${item.id}: no question ${item.answerId} was asked. Cite the answerId of a question you asked.`
  }
  if (cited.question.audience !== audience) {
    return `${item.id}: ${item.answerId} was asked of the ${cited.question.audience}, not the ${audience}.`
  }
  if (!cited.question.affects.includes(item.id)) {
    return `${item.id}: ${item.answerId} does not list ${item.id} in affects, so its answer cannot decide it.`
  }
  if (cited.answer === undefined || UNUSABLE.test(cited.answer)) {
    return `${item.id}: ${item.answerId} has no usable answer. Keep the finding and list it under uncertainties.`
  }
  if (before.category === "defect" && softens(before, item)) {
    return `${item.id} is a defect. An answer cannot withdraw, downgrade or reclassify it, even when the risk is accepted. Keep it and record the answer, or disprove it with evidence you verified.`
  }
  return undefined
}

interface Asked {
  readonly question: Question
  // Undefined until the host answers.
  readonly answer: string | undefined
}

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
  // Question ids are numbered across rounds, so one id names one question.
  const asked = new Map(
    review.rounds.flatMap((round) =>
      round.questions.map((question): [string, Asked] => [
        question.id,
        { question, answer: round.answers?.[question.id] },
      ]),
    ),
  )
  const unsupported = preliminary.flatMap((before) => {
    const item = decided.get(before.id)
    return item === undefined ? [] : (claimProblem(item, before, asked) ?? [])
  })
  const problems = [
    unresolved.length > 0 ? `Resolve these findings: ${unresolved.join(", ")}` : "",
    unknown.length > 0 ? `Unknown finding ids: ${unknown.join(", ")}` : "",
    unrevised.length > 0 ? `Give the revised finding for: ${unrevised.join(", ")}` : "",
    stray.length > 0 ? `Only a revised resolution may carry a revised finding: ${stray.join(", ")}` : "",
    ...unsupported,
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
  const findings = [...kept, ...added].toSorted((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  const mismatch = VERDICT_RULES[args.verdict](findings, review)
  if (mismatch) {
    return mismatch
  }
  const { snapshot, assessment } = review
  return {
    status: "complete" as const,
    verdict: args.verdict,
    summary: args.summary,
    findings,
    // A finding kept unchanged is listed only when an answer was recorded against it, as for an accepted risk.
    resolved: args.resolutions
      .filter((item) => item.disposition !== "kept" || item.basis !== "evidence")
      .map((item) => ({
        id: item.id,
        title: preliminary.find((known) => known.id === item.id)?.title ?? item.id,
        disposition: item.disposition,
        basis: item.basis,
        ...(item.basis === "evidence" ? {} : { answerId: item.answerId }),
        reason: item.reason,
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
      coverage: report(snapshot, review.coverage),
    },
  }
}
