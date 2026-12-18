import { z } from "zod"

// The review lives in one durable value. Each interactive turn runs in a fresh worker, so the workflow keeps nothing in
// memory between tool calls.
export const STATE_KEY = "code_reviewer.review"
export const MAX_QUESTIONS = 5
export const MAX_OPERATOR_QUESTIONS = 2
export const MAX_ROUNDS = 2

const nonblank = z.string().regex(/\S/u)

// The public input. Only the review target crosses from the host, so its account of the work cannot reach the
// independent pass.
const input = z
  .strictObject({
    target: z
      .enum(["worktree", "staged", "branch", "commit"])
      .optional()
      .describe(
        "worktree (default): uncommitted and untracked changes against HEAD. staged: the index against HEAD. branch: everything since the merge base with base, including uncommitted work. commit: one commit against its first parent.",
      ),
    base: nonblank.optional().describe("For branch: the ref to compare against. Defaults to origin/HEAD."),
    commit: nonblank.optional().describe("For commit: the commit to review."),
  })
  .superRefine((value, context) => {
    const target = value.target ?? "worktree"
    if (value.base !== undefined && target !== "branch") {
      context.addIssue({ code: "custom", path: ["base"], message: "base applies only to the branch target" })
    }
    if ((value.commit !== undefined) !== (target === "commit")) {
      context.addIssue({
        code: "custom",
        path: ["commit"],
        message: "commit is required for, and only for, the commit target",
      })
    }
  })
export type Input = z.infer<typeof input>

export const requiredSchema = z.object({
  input,
  workspace: z.string().optional(),
  config: z
    .strictObject({
      interview: z.boolean().optional().describe("Set false to review without asking the host any questions"),
    })
    .optional(),
})

const severity = z.enum(["critical", "high", "medium", "low"])
export type Severity = z.infer<typeof severity>
export const BLOCKING: ReadonlySet<Severity> = new Set(["critical", "high"])

const location = z.strictObject({
  path: nonblank,
  start: z.number().int().min(1),
  end: z.number().int().min(1),
})
export type Location = z.infer<typeof location>

export const finding = z.strictObject({
  severity,
  category: z.enum(["defect", "risk", "design", "simplification", "tests"]),
  title: nonblank.max(160),
  location: location.describe("Lines in the reviewed version, or in the base version for deleted code"),
  claim: nonblank.describe("What is wrong, with the concrete input or situation that shows it"),
  evidence: nonblank.describe("What in the code establishes the claim"),
  fix: z.string().optional().describe("The smallest change that resolves it"),
})
export type FindingInput = z.infer<typeof finding>

// The tool sets the origin from the phase. The model cannot claim it.
export type Origin = "independent" | "interview"

export interface Finding extends FindingInput {
  readonly id: string
  readonly origin: Origin
}

export const question = z.strictObject({
  audience: z
    .enum(["host", "operator"])
    .describe("host: the implementing agent can answer from its work. operator: needs a product or priority decision."),
  prompt: nonblank.max(1000),
  affects: z.array(nonblank).describe("Ids of preliminary findings whose outcome depends on the answer"),
})
export type QuestionInput = z.infer<typeof question>

export interface Question extends QuestionInput {
  readonly id: string
}

export interface Round {
  readonly questions: readonly Question[]
  readonly asked: boolean
  // Present once the host answered.
  readonly answers?: Readonly<Record<string, string>>
}

export interface Snapshot {
  readonly target: Required<Pick<Input, "target">> & Omit<Input, "target">
  readonly root: string
  readonly base: string
  readonly head: string
  // The commit whose history explains the reviewed code.
  readonly history: string
  readonly files: readonly string[]
  // Renamed files, from new path to old path.
  readonly renamed: Readonly<Record<string, string>>
  // Paths the snapshot cannot hold faithfully: submodules with uncommitted edits, and files that pass through a filter.
  readonly outside: readonly string[]
}

export interface Assessment {
  readonly summary: string
  readonly findings: readonly Finding[]
  readonly skipped: readonly { readonly path: string; readonly reason: string }[]
  readonly unverified: readonly string[]
}

export interface Review {
  readonly snapshot: Snapshot
  readonly viewed: readonly string[]
  readonly methodologies: readonly string[]
  // Absent until the independent pass is recorded. Never changed afterwards.
  readonly assessment?: Assessment
  readonly rounds: readonly Round[]
}

export const resolution = z.strictObject({
  id: nonblank.describe("A preliminary finding id"),
  disposition: z.enum(["kept", "revised", "withdrawn"]),
  basis: z
    .enum(["evidence", "host_claim", "operator_claim"])
    .describe("evidence: you verified it in the code. A claim explains intent but does not prove correctness."),
  reason: nonblank,
  revised: finding.optional().describe("The finding as it now stands. Required with revised, refused otherwise."),
})

export const verdict = z.enum(["approve", "approve_with_comments", "request_changes", "inconclusive"])

export const answers = z.strictObject({
  answers: z.array(z.strictObject({ id: z.string(), answer: z.string() })),
})
