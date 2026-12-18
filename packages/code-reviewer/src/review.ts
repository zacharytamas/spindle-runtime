import { z } from "zod"

// The review lives in one durable value. Each interactive turn runs in a fresh worker, so the workflow keeps nothing in
// memory between tool calls.
export const STATE_KEY = "code_reviewer.review"
export const MAX_QUESTIONS = 5
export const MAX_OPERATOR_QUESTIONS = 2
export const MAX_ROUNDS = 2

const nonblank = z.string().regex(/\S/u)

// The public input. Only the review target crosses from the host, so its account of the work cannot reach the
// independent pass. Neither field reviews the uncommitted work, or HEAD when there is none.
const input = z.strictObject({
  changes: z
    .enum(["uncommitted", "staged"])
    .optional()
    .describe("uncommitted: every change git add -A would record. staged: only what is staged. Omit with commit."),
  commit: nonblank
    .optional()
    .describe("A commit to review against its first parent: a hash, branch, tag or :/message. Omit with changes."),
})
export type Input = z.infer<typeof input>

export type Target = { readonly kind: "commit"; readonly commit: string } | { readonly kind: "uncommitted" | "staged" }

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
  // The target as resolved, with a commit as the host named it.
  readonly target: Target
  readonly root: string
  // The repository's own Git directory. Later turns reopen from it, never from the work tree.
  readonly repoDir: string
  // A commit's first parent, HEAD for uncommitted work, or the empty tree when there is none.
  readonly base: string
  // The reviewed commit, or the tree of the uncommitted work. Fixed once, so later edits cannot change it mid-review.
  readonly head: string
  // A private Git directory holding the uncommitted work's objects, removed when the review finishes.
  readonly store?: string
  // For uncommitted work, the commit HEAD named when the snapshot was taken, so history stays fixed too. Absent before
  // the first commit.
  readonly since?: string
  readonly files: readonly string[]
  // Renamed files, from new path to old path.
  readonly renamed: Readonly<Record<string, string>>
  // Changed files a filter driver (Git LFS, git-crypt) rewrites, with their working copy's id. Not reviewed.
  readonly filtered: Readonly<Record<string, string>>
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
