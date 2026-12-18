import { describe, expect, it } from "vitest"
import { conclude, conclusion as conclusionSchema } from "#code-reviewer/conclude.ts"
import type { Conclusion } from "#code-reviewer/conclude.ts"
import type { Finding, FindingInput, Question, Review, Round } from "#code-reviewer/review.ts"

const at = { path: "src/average.js", start: 1, end: 1 }

const defect: Finding = {
  id: "F1",
  origin: "independent",
  severity: "high",
  category: "defect",
  title: "average of an empty list is NaN",
  location: at,
  claim: "average([]) divides 0 by 0 and returns NaN",
  evidence: "reduce starts at 0 and xs.length is 0",
}

const concern: Finding = {
  id: "F2",
  origin: "independent",
  severity: "medium",
  category: "design",
  title: "half duplicates a helper",
  location: at,
  claim: "math.js already halves numbers",
  evidence: "math.js exports half",
}

const ask = (id: string, affects: string[]): Question => ({
  id,
  audience: id.startsWith("host") ? "host" : "operator",
  prompt: `Question ${id}?`,
  affects,
})

// Two answered rounds, numbered across rounds as follow_up numbers them.
const rounds: Round[] = [
  {
    questions: [ask("host-1", ["F1"]), ask("operator-2", ["F2"]), ask("host-3", ["F2"])],
    asked: true,
    answers: { "host-1": "Callers check for empty lists.", "operator-2": "Operator: accepted.", "host-3": "unknown" },
  },
  {
    questions: [ask("host-4", ["F2"]), ask("operator-5", ["F1"])],
    asked: true,
    answers: { "host-4": "The duplicate is temporary and tracked.", "operator-5": "Operator: we accept the risk." },
  },
]

const review = (interview: Round[] = rounds): Review => ({
  snapshot: {
    target: { kind: "commit", commit: "HEAD" },
    root: "/repo",
    repoDir: "/repo/.git",
    base: "base",
    head: "head",
    files: ["src/average.js"],
    renamed: {},
    filtered: {},
    withheld: [],
    unsupported: [],
  },
  coverage: { complete: ["src/average.js"], partial: [] },
  methodologies: [],
  assessment: { summary: "Adds half.", findings: [defect, concern], skipped: [], unverified: [] },
  rounds: interview,
})

type Resolution = Conclusion["resolutions"][number]

const incomplete = (): Review => ({ ...review(), coverage: { complete: [], partial: [] } })

const keep = (id: string): Resolution => ({ id, disposition: "kept", basis: "evidence", reason: "Still holds." })
const withdrawEvidence = (id: string): Resolution => ({
  id,
  disposition: "withdrawn",
  basis: "evidence",
  reason: "The code disproves it.",
})

const revise = (finding: Finding, change: Partial<FindingInput>): FindingInput => {
  const { id: _, origin: _origin, ...input } = finding
  return { ...input, ...change }
}

const conclusion = (verdict: Conclusion["verdict"], resolutions: Resolution[], added?: FindingInput[]): Conclusion => ({
  verdict,
  summary: "Reviewed.",
  resolutions,
  ...(added === undefined ? {} : { added }),
})

const refusal = (value: ReturnType<typeof conclude>) => (typeof value === "string" ? value : "")

// Withdraws the design concern on the operator's one answer.
const settleOn = (answer: string) => {
  const single: Round[] = [{ questions: [ask("operator-1", ["F2"])], asked: true, answers: { "operator-1": answer } }]
  const settled: Resolution = {
    id: "F2",
    disposition: "withdrawn",
    basis: "operator_claim",
    answerId: "operator-1",
    reason: "x",
  }
  return conclude(review(single), conclusion("request_changes", [keep("F1"), settled]))
}

describe("evidence-backed reconciliation", () => {
  it("keeps a defect the operator accepted, with the cited answer in the result", () => {
    const result = conclude(
      review(),
      conclusion("request_changes", [
        { id: "F1", disposition: "kept", basis: "operator_claim", answerId: "operator-5", reason: "Risk accepted." },
        keep("F2"),
      ]),
    )
    expect(result).toMatchObject({
      verdict: "request_changes",
      findings: [{ id: "F1" }, { id: "F2" }],
      resolved: [
        { id: "F1", disposition: "kept", basis: "operator_claim", answerId: "operator-5", reason: "Risk accepted." },
      ],
    })
  })

  it("settles a judgment concern on a relevant answer, from the first round or a follow-up", () => {
    const withdrawn = conclude(
      review(),
      conclusion("request_changes", [
        keep("F1"),
        { id: "F2", disposition: "withdrawn", basis: "operator_claim", answerId: "operator-2", reason: "Accepted." },
      ]),
    )
    expect(withdrawn).toMatchObject({
      findings: [{ id: "F1" }],
      resolved: [{ id: "F2", disposition: "withdrawn", basis: "operator_claim", answerId: "operator-2" }],
    })
    const downgraded = conclude(
      review(),
      conclusion("approve", [
        withdrawEvidence("F1"),
        {
          id: "F2",
          disposition: "revised",
          basis: "host_claim",
          answerId: "host-4",
          reason: "Temporary.",
          revised: revise(concern, { severity: "low" }),
        },
      ]),
    )
    expect(downgraded).toMatchObject({
      verdict: "approve",
      findings: [{ id: "F2", severity: "low" }],
      resolved: [
        { id: "F1", disposition: "withdrawn", basis: "evidence" },
        { id: "F2", disposition: "revised", basis: "host_claim", answerId: "host-4" },
      ],
    })
  })

  it("lets a claim raise a defect or move its location, but only evidence soften it", () => {
    const raised = conclude(
      review(),
      conclusion("request_changes", [
        {
          id: "F1",
          disposition: "revised",
          basis: "host_claim",
          answerId: "host-1",
          reason: "Worse than thought.",
          revised: revise(defect, { severity: "critical" }),
        },
        keep("F2"),
      ]),
    )
    expect(raised).toMatchObject({ findings: [{ id: "F1", severity: "critical" }, { id: "F2" }] })
    const downgraded = conclude(
      review(),
      conclusion("approve_with_comments", [
        {
          id: "F1",
          disposition: "revised",
          basis: "evidence",
          reason: "Only one caller, which never passes an empty list.",
          revised: revise(defect, { severity: "medium" }),
        },
        keep("F2"),
      ]),
    )
    expect(downgraded).toMatchObject({ verdict: "approve_with_comments", findings: [{ severity: "medium" }, {}] })
  })

  const softened: [string, Resolution][] = [
    [
      "withdrawn",
      { id: "F1", disposition: "withdrawn", basis: "operator_claim", answerId: "operator-5", reason: "Accepted." },
    ],
    [
      "downgraded",
      {
        id: "F1",
        disposition: "revised",
        basis: "host_claim",
        answerId: "host-1",
        reason: "Callers check.",
        revised: revise(defect, { severity: "low" }),
      },
    ],
    [
      "reclassified",
      {
        id: "F1",
        disposition: "revised",
        basis: "host_claim",
        answerId: "host-1",
        reason: "Callers check.",
        revised: revise(defect, { category: "risk" }),
      },
    ],
  ]

  it.each(softened)("refuses a defect %s on a claim", (_, resolution) => {
    expect(refusal(conclude(review(), conclusion("approve_with_comments", [resolution, keep("F2")])))).toContain(
      "F1 is a defect",
    )
  })

  const unbacked: [string, Resolution, string][] = [
    [
      "an answer id that was never asked",
      { id: "F2", disposition: "withdrawn", basis: "host_claim", answerId: "host-9", reason: "x" },
      "F2: no question host-9 was asked",
    ],
    [
      "an answer from the other audience",
      { id: "F2", disposition: "withdrawn", basis: "operator_claim", answerId: "host-4", reason: "x" },
      "F2: host-4 was asked of the host, not the operator",
    ],
    [
      "an answer to a question about another finding",
      { id: "F2", disposition: "withdrawn", basis: "operator_claim", answerId: "operator-5", reason: "x" },
      "F2: operator-5 does not list F2 in affects",
    ],
    [
      "an unknown answer",
      { id: "F2", disposition: "withdrawn", basis: "host_claim", answerId: "host-3", reason: "x" },
      "F2: host-3 has no usable answer",
    ],
  ]

  it("requires an answer id on a claim and refuses one on evidence, before reconciling", () => {
    const parse = (value: object) => conclusionSchema.safeParse(conclusion("request_changes", [value as Resolution]))
    expect(parse({ id: "F2", disposition: "withdrawn", basis: "host_claim", reason: "x" }).success).toBe(false)
    expect(parse({ ...withdrawEvidence("F2"), answerId: "host-4" }).success).toBe(false)
    expect(parse({ ...withdrawEvidence("F2") }).success).toBe(true)
    expect(
      parse({ id: "F2", disposition: "withdrawn", basis: "host_claim", answerId: "host-4", reason: "x" }).success,
    ).toBe(true)
  })

  it.each(unbacked)("refuses %s", (_, resolution, message) => {
    expect(refusal(conclude(review(), conclusion("request_changes", [keep("F1"), resolution])))).toContain(message)
  })

  it.each([
    "",
    "  ",
    "unknown",
    "Unknown: never measured",
    "unavailable",
    "Operator: unavailable",
    "operator:  UNKNOWN.",
    "Operator:",
    "Unavailable - they are on leave",
    "Unknown?",
    "Operator: unavailable?",
    "unknown…",
    "unknown/unsure",
  ])("refuses to settle a concern on the unusable answer %j", (answer) => {
    expect(refusal(settleOn(answer))).toContain("F2: operator-1 has no usable answer")
  })

  it.each([
    "Unknown keys are rejected by the schema, so this is intended.",
    "Operator: unavailable features are hidden on purpose.",
    "Yes, unknown input is handled upstream.",
    "Unknown `foo` keys are rejected by the parser.",
    'Unavailable "legacy" flags are dropped on load.',
    "Unknown [x] entries pass through unchanged.",
  ])("settles a concern on the answer %j even though it mentions unknown or unavailable", (answer) => {
    expect(settleOn(answer)).toMatchObject({ resolved: [{ id: "F2", answerId: "operator-1" }] })
  })

  it.each([
    ["approve", "medium", "approve allows only low findings"],
    ["approve_with_comments", "high", "approve_with_comments allows only medium or low findings"],
    ["approve", "critical", "approve allows only low findings"],
  ] as const)("refuses %s while a %s finding stands, added findings included", (verdict, severity, message) => {
    const added = revise(concern, { severity })
    const result = conclude(review(), conclusion(verdict, [withdrawEvidence("F1"), withdrawEvidence("F2")], [added]))
    expect(refusal(result)).toContain(message)
  })

  it("refuses request_changes with nothing left to change, and keeps inconclusive available", () => {
    const cleared = [withdrawEvidence("F1"), withdrawEvidence("F2")]
    expect(refusal(conclude(review(), conclusion("request_changes", cleared)))).toContain(
      "request_changes needs a finding that stands. Use an approval verdict the coverage allows, or inconclusive.",
    )
    expect(conclude(review(), conclusion("approve", cleared))).toMatchObject({ verdict: "approve", findings: [] })
    expect(conclude(review(), conclusion("inconclusive", cleared))).toMatchObject({ verdict: "inconclusive" })
    expect(conclude(review(), conclusion("inconclusive", [keep("F1"), keep("F2")]))).toMatchObject({
      verdict: "inconclusive",
      findings: [{ id: "F1" }, { id: "F2" }],
    })
    const added = revise(defect, {})
    expect(conclude(review(), conclusion("request_changes", cleared, [added]))).toMatchObject({
      findings: [{ id: "N1", origin: "interview" }],
    })
  })

  it.each(["approve", "approve_with_comments"] as const)(
    "refuses %s with incomplete coverage before checking a high finding",
    (verdict) => {
      const message = refusal(conclude(incomplete(), conclusion(verdict, [keep("F1"), keep("F2")])))
      expect(message).toContain("Not fully read: src/average.js.")
      expect(message).not.toContain("allows only")
    },
  )

  it("refuses request_changes with zero standing findings using the new message", () => {
    const cleared = [withdrawEvidence("F1"), withdrawEvidence("F2")]
    expect(refusal(conclude(review(), conclusion("request_changes", cleared)))).toBe(
      "request_changes needs a finding that stands. Use an approval verdict the coverage allows, or inconclusive.",
    )
  })

  it("allows request_changes with one standing finding", () => {
    expect(conclude(review(), conclusion("request_changes", [keep("F1"), withdrawEvidence("F2")]))).toMatchObject({
      verdict: "request_changes",
      findings: [{ id: "F1" }],
    })
  })

  it("allows inconclusive with incomplete coverage", () => {
    expect(conclude(incomplete(), conclusion("inconclusive", [keep("F1"), keep("F2")]))).toMatchObject({
      verdict: "inconclusive",
      findings: [{ id: "F1" }, { id: "F2" }],
    })
  })
})
