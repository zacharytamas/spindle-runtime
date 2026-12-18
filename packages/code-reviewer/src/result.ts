import { report } from "#code-reviewer/coverage.ts"
import type { Finding, Review } from "#code-reviewer/review.ts"

// The host's answers are repeated in the result for the operator. A long one is cut, not dropped.
const MAX_ANSWER_CHARS = 4000
const PRELIMINARY_NOTE = "Preliminary and unreconciled: the reviewer did not finish, so this is not a verdict."
const CUT_SUFFIX = " [cut]"
const FALLBACK_REASON_LENGTHS = [1000, 250, 60, 0] as const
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

const shrinkText = (value: string, level: (typeof LEVELS)[number], counts: Counts): string => {
  if (value.length > level.text) {
    counts.texts += 1
    return `${head(value, level.text)}${CUT_SUFFIX}`
  }
  return value
}

const shrink = (value: unknown, level: (typeof LEVELS)[number], counts: Counts): unknown => {
  if (typeof value === "string") {
    return shrinkText(value, level, counts)
  }
  if (Array.isArray(value)) {
    const kept = value.slice(0, level.items)
    counts.items += value.length - kept.length
    return kept.map((item) => shrink(item, level, counts))
  }
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      copy[key] = shrink(item, level, counts)
    }
    return copy
  }
  return value
}

export const fit = (value: IncompleteResult, maxBytes: number): string => {
  const encoder = new TextEncoder()
  const bytes = (text: string) => encoder.encode(text).length
  const original = JSON.stringify(value)
  if (bytes(original) <= maxBytes) {
    return original
  }
  const { status, reason, ...rest } = value
  for (const level of LEVELS) {
    const counts: Counts = { texts: 0, items: 0 }
    const shrunkRest: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(rest)) {
      shrunkRest[key] = shrink(item, level, counts)
    }
    const text = JSON.stringify({
      status,
      reason: shrinkText(reason, level, counts),
      ...shrunkRest,
      truncated: { texts: counts.texts, items: counts.items },
    })
    if (bytes(text) <= maxBytes) {
      return text
    }
  }
  for (const length of FALLBACK_REASON_LENGTHS) {
    const text = JSON.stringify({
      status,
      reason: head(reason, length),
      truncated: { result: true },
    })
    if (bytes(text) <= maxBytes) {
      return text
    }
  }
  throw new RangeError("maxBytes is too small for an incomplete result.")
}
