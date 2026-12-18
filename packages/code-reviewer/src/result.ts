import { report } from "#code-reviewer/coverage.ts"
import type { Finding, Review } from "#code-reviewer/review.ts"

// The host's answers are repeated in the result for the operator. A long one is cut, not dropped.
const MAX_ANSWER_CHARS = 4000
const PRELIMINARY_NOTE = "Preliminary and unreconciled: the reviewer did not finish, so this is not a verdict."
const CUT_SUFFIX = " [cut]"
const FALLBACK_REASON_CHARS = 1000
const LEVELS = [
  { text: 2000, items: 200 },
  { text: 500, items: 50 },
  { text: 120, items: 10 },
] as const

export const interviewOf = (review: Review) =>
  review.rounds.flatMap((round) =>
    round.questions.map((item) => ({
      id: item.id,
      audience: item.audience,
      question: item.prompt,
      answer: round.answers?.[item.id]?.slice(0, MAX_ANSWER_CHARS) ?? null,
    })),
  )

export const reviewedOf = (review: Review) => {
  const { snapshot, assessment, coverage, methodologies } = review
  return {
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
    withheld: snapshot.withheld,
    methodologies,
    coverage: report(snapshot, coverage),
  }
}

export interface IncompleteResult {
  readonly status: "incomplete"
  readonly reason: string
  readonly preliminary?: {
    readonly note: string
    readonly summary: string
    readonly findings: readonly Finding[]
    readonly uncertainties: readonly string[]
  }
  readonly interview: ReturnType<typeof interviewOf>
  readonly reviewed?: ReturnType<typeof reviewedOf> & { readonly changedSince: readonly string[] | null }
}

export const incompleteResult = (
  review: Review | undefined,
  reason: string,
  changedSince: readonly string[] | null,
): IncompleteResult => {
  if (!review) {
    return { status: "incomplete" as const, reason, interview: [] }
  }
  const { assessment } = review
  return {
    status: "incomplete" as const,
    reason,
    ...(assessment
      ? {
          preliminary: {
            note: PRELIMINARY_NOTE,
            summary: assessment.summary,
            findings: assessment.findings,
            uncertainties: assessment.unverified,
          },
        }
      : {}),
    interview: interviewOf(review),
    reviewed: { ...reviewedOf(review), changedSince },
  }
}

// Cut at `max` UTF-16 units without splitting a surrogate pair.
const head = (text: string, max: number) => {
  if (text.length <= max) {
    return text
  }
  const end = max
  const code = text.codePointAt(end - 1)
  if (code !== undefined && code > 0xff_ff) {
    return text.slice(0, end - 1)
  }
  return text.slice(0, end)
}

interface Counts {
  texts: number
  items: number
}

const shrink = (value: unknown, level: (typeof LEVELS)[number], counts: Counts, top = false): unknown => {
  if (typeof value === "string") {
    if (value.length > level.text) {
      counts.texts += 1
      return `${head(value, level.text)}${CUT_SUFFIX}`
    }
    return value
  }
  if (Array.isArray(value)) {
    const kept = value.slice(0, level.items)
    counts.items += value.length - kept.length
    return kept.map((item) => shrink(item, level, counts))
  }
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      // The status must stay exact so a cut result can never be mistaken for another outcome.
      copy[key] = top && key === "status" ? item : shrink(item, level, counts)
    }
    return copy
  }
  return value
}

export const fit = (value: object, maxBytes: number): string => {
  const encoder = new TextEncoder()
  const bytes = (text: string) => encoder.encode(text).length
  const original = JSON.stringify(value)
  if (bytes(original) <= maxBytes) {
    return original
  }
  for (const level of LEVELS) {
    const counts: Counts = { texts: 0, items: 0 }
    const shrunk = shrink(value, level, counts, true) as Record<string, unknown>
    const text = JSON.stringify({ ...shrunk, truncated: { texts: counts.texts, items: counts.items } })
    if (bytes(text) <= maxBytes) {
      return text
    }
  }
  const source = value as { readonly status?: unknown; readonly reason?: unknown }
  const reason = typeof source.reason === "string" ? head(source.reason, FALLBACK_REASON_CHARS) : ""
  return JSON.stringify({ status: source.status, reason, truncated: { result: true } })
}
