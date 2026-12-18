import { z } from "zod"
import { config } from "#code-reviewer/settings.ts"
import type { WithheldFile } from "#code-reviewer/withheld.ts"

// The review lives in one durable value. Each interactive turn runs in a fresh worker, so the workflow keeps nothing in
// memory between tool calls.
export const STATE_KEY = "code_reviewer.review"
export const MAX_QUESTIONS = 5
export const MAX_OPERATOR_QUESTIONS = 2

const nonblank = z.string().regex(/\S/u)

// The public input. Only the review target crosses from the host, so its account of the work cannot reach the
// independent pass. With no field set, the uncommitted work is reviewed, or HEAD when there is none. At most one is set.
const input = z.strictObject({
  changes: z
    .enum(["uncommitted", "staged"])
    .optional()
    .describe("uncommitted: every change git add -A would record. staged: only what is staged. Omit with commit."),
  commit: nonblank
    .optional()
    .describe("A commit to review against its first parent: a hash, branch, tag or :/message. Omit with changes."),
  base: nonblank
    .optional()
    .describe(
      "A branch, tag or commit. Reviews the commits since its merge base with HEAD plus all uncommitted work. Omit with changes and commit.",
    ),
})
export type Input = z.infer<typeof input>

export type Target =
  | { readonly kind: "commit"; readonly commit: string }
  | { readonly kind: "uncommitted" | "staged" }
  | { readonly kind: "branch"; readonly base: string }

export const requiredSchema = z.object({
  input,
  workspace: z.string().optional(),
  config: config.optional(),
})

const severity = z.enum(["critical", "high", "medium", "low"])
export type Severity = z.infer<typeof severity>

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
  prompt: nonblank
    .max(1000)
    .describe(
      "Ask neutrally. Do not reveal your findings, their severity or your verdict: ask what should happen, not whether something is a bug.",
    ),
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
  // A commit's first parent, a branch review's merge base commit, HEAD's tree for uncommitted work, or the empty tree
  // when there is none.
  readonly base: string
  // The reviewed commit, a branch review's snapshot tree, or the tree of the uncommitted work. Fixed once, so later
  // edits cannot change it mid-review.
  readonly head: string
  // A private Git directory holding the snapshot's objects, removed when the review finishes.
  readonly store?: string
  // For uncommitted work and branch reviews, the commit HEAD named when the snapshot was taken, so history stays fixed
  // too. Absent before the first commit.
  readonly since?: string
  readonly files: readonly string[]
  // Renamed files, from new path to old path.
  readonly renamed: Readonly<Record<string, string>>
  // Changed files a filter driver (Git LFS, git-crypt) rewrites, with their working copy's id. Not reviewed.
  readonly filtered: Readonly<Record<string, string>>
  // Files withheld because their name suggests credentials, sorted by path. Not reviewed.
  readonly withheld: readonly WithheldFile[]
  // Changed files in `files` whose diff Git cannot show as text (binary), sorted. They need no coverage and are
  // reported apart.
  readonly unsupported: readonly string[]
}

// A file whose own diff was delivered only in part: how many pages it has and which were delivered, ascending.
export interface PartialRead {
  readonly path: string
  readonly pages: number
  readonly read: readonly number[]
}

// What read_diff delivered of the readable changes. Both lists are sorted by path and never share a path.
export interface Coverage {
  // Files whose whole diff was delivered, in one read or as every page of their own diff.
  readonly complete: readonly string[]
  readonly partial: readonly PartialRead[]
}

export interface Assessment {
  readonly summary: string
  readonly findings: readonly Finding[]
  readonly skipped: readonly { readonly path: string; readonly reason: string }[]
  readonly unverified: readonly string[]
}

export interface Review {
  readonly snapshot: Snapshot
  // What read_diff delivered during the independent pass. Frozen once the assessment is recorded, so later reads
  // cannot change the coverage the assessment rests on.
  readonly coverage: Coverage
  readonly methodologies: readonly string[]
  // Absent until the independent pass is recorded. Never changed afterwards.
  readonly assessment?: Assessment
  readonly rounds: readonly Round[]
}

const decision = {
  id: nonblank.describe("A preliminary finding id"),
  disposition: z.enum(["kept", "revised", "withdrawn"]),
  reason: nonblank,
  revised: finding.optional().describe("The finding as it now stands. Required with revised, refused otherwise."),
}

// A claim must name the answer it rests on, so the result can show which words decided a finding. The spec's tool
// arguments allow a plain union, not a discriminated one. Its failure names the fix, since the runtime shows only the
// top message.
export const resolution = z.union(
  [
    z.strictObject({
      ...decision,
      basis: z.literal("evidence").describe("You verified it in the code."),
    }),
    z.strictObject({
      ...decision,
      basis: z
        .enum(["host_claim", "operator_claim"])
        .describe(
          "An answer decided it. A claim can settle intent, priority or a judgment call. It cannot withdraw, downgrade or reclassify a defect: an accepted risk is still a defect.",
        ),
      answerId: nonblank.describe("The id of the answered question it rests on. That question must list this finding."),
    }),
  ],
  {
    error: "Give evidence with no answerId, or host_claim or operator_claim with the answerId it rests on.",
  },
)
export type Resolution = z.infer<typeof resolution>

export const verdict = z.enum(["approve", "approve_with_comments", "request_changes", "inconclusive"])
export type Verdict = z.infer<typeof verdict>

export const answers = z.strictObject({
  answers: z.array(z.strictObject({ id: z.string(), answer: z.string() })),
})
