import { realpathSync } from "node:fs"
import type { ThreadState, ToolResult } from "@standardagents/spec"
import { NO_COVERAGE } from "#code-reviewer/coverage.ts"
import * as git from "#code-reviewer/git.ts"
import {
  answers as answersSchema,
  MAX_OPERATOR_QUESTIONS,
  MAX_QUESTIONS,
  requiredSchema,
  STATE_KEY,
} from "#code-reviewer/review.ts"
import type {
  Coverage,
  Finding,
  FindingInput,
  Input,
  Location,
  QuestionInput,
  Review,
  Round,
  Snapshot,
  Target,
} from "#code-reviewer/review.ts"
import { policy } from "#code-reviewer/settings.ts"
import { withhold } from "#code-reviewer/withheld.ts"

export const MAX_OUTPUT_CHARS = 60_000
const ANSWER_PAGE = 50
export const MAX_READ_LINES = 400
export const MAX_SEARCH_LINES = 200

export const success = (result: string): ToolResult => ({ status: "success", result })
const refuse = (error: string): ToolResult => ({ status: "error", error, result: error })

export class RefusedError extends Error {
  override name = "RefusedError"
}

// Every tool body runs through here, so expected refusals reach the model as retryable errors.
export const guarded =
  <A>(run: (state: ThreadState, args: A) => Promise<string>) =>
  async (state: ThreadState, args: A): Promise<ToolResult> => {
    try {
      return success(await run(state, args))
    } catch (error) {
      if (error instanceof RefusedError || error instanceof git.GitError) {
        return refuse(error.message)
      }
      throw error
    } finally {
      git.closeAll()
    }
  }

export const settings = (state: ThreadState) => {
  const parsed = requiredSchema.safeParse(state.arguments)
  if (!parsed.success) {
    throw new RefusedError("The review request is invalid. Stop and report that the invocation is misconfigured.")
  }
  if (!parsed.data.workspace) {
    throw new RefusedError("No workspace was bound to this review. The host must supply the repository path.")
  }
  return {
    workspace: parsed.data.workspace,
    input: parsed.data.input,
    policy: policy(parsed.data.config),
  }
}

type StoredReview = Omit<Review, "snapshot" | "coverage"> & {
  // Legacy state from before coverage replaced viewed. Never upgraded: an unread change stays unread.
  readonly viewed?: unknown
  readonly coverage?: Coverage
  readonly snapshot: Omit<Snapshot, "unsupported"> & { readonly unsupported?: readonly string[] }
}

export const load = async (state: ThreadState) => {
  const stored = await state.getValue<StoredReview>(STATE_KEY)
  if (!stored) {
    return undefined
  }
  const { viewed: _viewed, ...rest } = stored
  const review: Review = {
    ...rest,
    snapshot: { ...rest.snapshot, unsupported: rest.snapshot.unsupported ?? [] },
    coverage: rest.coverage ?? NO_COVERAGE,
  }
  return review
}
export const save = (state: ThreadState, review: Review) => state.setValue(STATE_KEY, review)

const sameCoverage = (a: Coverage, b: Coverage) =>
  a.complete.length === b.complete.length &&
  a.partial.length === b.partial.length &&
  a.complete.every((path, index) => path === b.complete[index]) &&
  a.partial.every((item, index) => {
    const other = b.partial[index]
    return (
      other !== undefined &&
      item.path === other.path &&
      item.pages === other.pages &&
      item.read.length === other.read.length &&
      item.read.every((page, at) => page === other.read[at])
    )
  })

// Coverage is recorded only during the independent pass and saved only when it changes.
export const recordCoverage = async (state: ThreadState, review: Review, update: (coverage: Coverage) => Coverage) => {
  if (review.assessment) {
    return review
  }
  const coverage = update(review.coverage)
  if (sameCoverage(coverage, review.coverage)) {
    return review
  }
  const updated = { ...review, coverage }
  await save(state, updated)
  return updated
}

export const open = (review: Review) =>
  git.reopenRepo(review.snapshot.root, review.snapshot.repoDir, review.snapshot.store)

interface Picked {
  readonly target: Target
  readonly repo: git.Repo
  readonly base: string
  readonly head: string
  readonly taken?: git.Snapshotted
  readonly since?: string
}

const requireWorkTree = (repo: git.Repo, workspace: string) => {
  // core.worktree can name another directory as the work tree. Its files are not the workspace's changes.
  if (!git.inside(realpathSync(workspace), realpathSync(repo.root))) {
    throw new RefusedError(
      `Git's work tree for this repository is ${repo.root}, outside the workspace. Review a commit or the staged changes.`,
    )
  }
}

const ofCommit = (repo: git.Repo, commit: string): Picked => {
  const head = git.resolveCommit(repo, commit)
  return { target: { kind: "commit", commit }, repo, base: git.parentOf(repo, head), head }
}

const ofSnapshot = (
  repo: git.Repo,
  target: Target,
  taken: git.Snapshotted,
  base: string,
  since: string | undefined,
): Picked => ({
  target,
  repo: git.reopenRepo(repo.root, repo.repoDir, taken.store),
  base,
  head: taken.tree,
  taken,
  ...(since === undefined ? {} : { since }),
})

const ofBranch = (repo: git.Repo, workspace: string, base: string): Picked => {
  const head = git.headCommit(repo)
  if (head === undefined) {
    throw new RefusedError(
      "A branch review needs a commit at HEAD, and HEAD has no commit yet. Omit base to review the uncommitted work.",
    )
  }
  const mergeBase = git.mergeBase(repo, git.resolveCommit(repo, base), head)
  if (mergeBase === undefined) {
    throw new RefusedError(`${JSON.stringify(base)} shares no history with HEAD.`)
  }
  requireWorkTree(repo, workspace)
  const taken = git.snapshot(repo, "uncommitted")
  return ofSnapshot(repo, { kind: "branch", base }, taken, mergeBase, head)
}

// Resolves the one target the host named. With none, the uncommitted work when there is any, HEAD otherwise.
const pick = (repo: git.Repo, workspace: string, input: Input): Picked => {
  const targets = [input.changes, input.commit, input.base].filter((value) => value !== undefined)
  if (targets.length > 1) {
    throw new RefusedError("Pass only one of changes, commit or base.")
  }
  if (input.commit !== undefined) {
    return ofCommit(repo, input.commit)
  }
  if (input.base !== undefined) {
    return ofBranch(repo, workspace, input.base)
  }
  const kind = input.changes ?? "uncommitted"
  if (kind === "uncommitted") {
    requireWorkTree(repo, workspace)
  }
  const taken = git.snapshot(repo, kind)
  const commit = git.headCommit(repo)
  const base = commit === undefined ? repo.emptyTree : git.treeOf(repo, commit)
  // Nothing uncommitted, filtered or withheld edits included: review the last commit instead.
  const clean = taken.tree === base && Object.keys(taken.excluded).length === 0 && taken.withheld.length === 0
  if (input.changes === undefined && commit !== undefined && clean) {
    return ofCommit(repo, "HEAD")
  }
  return ofSnapshot(repo, { kind }, taken, base, commit)
}

// A branch review snapshots all uncommitted work; a commit has nothing to drift from.
const SNAPSHOT_KIND = {
  commit: undefined,
  uncommitted: "uncommitted",
  staged: "staged",
  branch: "uncommitted",
} as const satisfies Record<Target["kind"], git.SnapshotKind | undefined>

export const snapshotKind = (target: Target): git.SnapshotKind | undefined => SNAPSHOT_KIND[target.kind]

// The first inspection fixes what is reviewed: a commit is resolved once, and uncommitted work is snapshot once. Later
// reads use the stored ids, so neither a moving branch nor an edit during the interview changes what was reviewed.
export const ensureReview = async (state: ThreadState) => {
  const existing = await load(state)
  if (existing) {
    return { review: existing, repo: open(existing) }
  }
  const { workspace, input } = settings(state)
  const { target, repo, base, head, taken, since } = pick(git.openRepo(workspace), workspace, input)
  const changed = git.changedFiles(repo, base, head)
  const { files: readable, withheld } = withhold(changed, taken?.withheld ?? [])
  const review: Review = {
    snapshot: {
      target,
      root: repo.root,
      repoDir: repo.repoDir,
      base,
      head,
      ...(taken === undefined ? {} : { store: taken.store }),
      ...(since === undefined ? {} : { since }),
      files: readable.map((file) => file.path),
      renamed: Object.fromEntries(
        readable.flatMap((file) => (file.from === undefined ? [] : [[file.path, file.from]])),
      ),
      filtered: taken?.excluded ?? {},
      withheld,
      unsupported: readable
        .filter((file) => file.added === null)
        .map((file) => file.path)
        .toSorted(),
    },
    coverage: NO_COVERAGE,
    methodologies: [],
    rounds: [],
  }
  await save(state, review)
  // Saved, so later turns can read the snapshot. A failure before here lets the tool call remove it.
  if (taken !== undefined) {
    git.keep(taken.store)
  }
  return { review, repo }
}

// Own entries only, so a file named "constructor" or "toString" is not mistaken for a rename.
export const renamedFrom = (snapshot: Snapshot, file: string | undefined) =>
  file !== undefined && Object.hasOwn(snapshot.renamed, file) ? snapshot.renamed[file] : undefined

export const numbered = (text: string, start: number) =>
  text
    .split("\n")
    .map((line, index) => `${start + index}\t${line}`)
    .join("\n")

// A file's lines, without the empty entry a final newline leaves. An empty file has none.
export const linesOf = (text: string) =>
  text === "" ? [] : (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n")

export const capped = (text: string, hint: string) =>
  text.length <= MAX_OUTPUT_CHARS
    ? text
    : `${text.slice(0, MAX_OUTPUT_CHARS)}\n[cut at ${MAX_OUTPUT_CHARS} of ${text.length} characters. ${hint}]`

// A location must name real lines, in the reviewed version or, for removed code, the base version.
const checkLocation = (repo: git.Repo, snapshot: Snapshot, location: Location) => {
  if (location.end < location.start) {
    return `${location.path}: end ${location.end} is before start ${location.start}`
  }
  for (const tree of [snapshot.head, snapshot.base]) {
    const name = git.canonical(repo, tree, location.path)
    const text = name === undefined ? undefined : git.blob(repo, tree, name)
    // An empty file has no lines, so line 1 names the file itself.
    if (text !== undefined && location.end <= Math.max(1, linesOf(text).length)) {
      return undefined
    }
  }
  return `${location.path}:${location.start}-${location.end} does not exist in the reviewed or base version`
}

export const checkFindings = (repo: git.Repo, snapshot: Snapshot, findings: readonly FindingInput[]) => {
  const problems = findings.flatMap((item) => checkLocation(repo, snapshot, item.location) ?? [])
  if (problems.length > 0) {
    throw new RefusedError(`Fix these locations and call again:\n${problems.join("\n")}`)
  }
}

export const stage = (
  findings: readonly Finding[],
  prior: readonly Round[],
  questions: readonly QuestionInput[],
  rounds: number,
): Round => {
  if (rounds === 0) {
    throw new RefusedError("This repository disabled the interview. Record the assessment without questions.")
  }
  if (prior.length >= rounds) {
    throw new RefusedError("No more rounds. Finish the review and list what stays uncertain.")
  }
  if (questions.length > MAX_QUESTIONS) {
    throw new RefusedError(
      `Ask at most ${MAX_QUESTIONS} questions. Keep those that could change a finding or the verdict.`,
    )
  }
  if (questions.filter((item) => item.audience === "operator").length > MAX_OPERATOR_QUESTIONS) {
    throw new RefusedError(
      `Ask the operator at most ${MAX_OPERATOR_QUESTIONS} questions. Interrupting the human is costly.`,
    )
  }
  const unknown = questions.flatMap((item) => item.affects.filter((id) => !findings.some((known) => known.id === id)))
  if (unknown.length > 0) {
    throw new RefusedError(`affects names unknown findings: ${unknown.join(", ")}`)
  }
  const offset = prior.reduce((sum, item) => sum + item.questions.length, 0)
  return {
    questions: questions.map((item, index) => ({ ...item, id: `${item.audience}-${offset + index + 1}` })),
    asked: false,
  }
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// The host's answers arrive as the latest user message. The tool reads them itself, so the model cannot misquote them.
// The runtime delivers each answer batch as the newest user message, however much the reviewer did after it.
const latestAnswers = async (state: ThreadState, round: Round) => {
  for (let offset = 0; ; offset += ANSWER_PAGE) {
    const { messages, hasMore } = await state.getMessages({ order: "desc", limit: ANSWER_PAGE, offset })
    const message = messages.find((item) => item.role === "user")
    if (message) {
      const parsed = answersSchema.safeParse(parseJson(message.content ?? ""))
      // Exactly one answer for each staged question, as the interactive contract requires.
      const ids = parsed.success ? parsed.data.answers.map((item) => item.id).toSorted() : []
      const matches =
        parsed.success &&
        ids.length === round.questions.length &&
        ids.every((id, at) => id === round.questions.map((question) => question.id).toSorted()[at])
      return matches ? Object.fromEntries(parsed.data.answers.map((item) => [item.id, item.answer])) : undefined
    }
    if (!hasMore) {
      return undefined
    }
  }
}

export const recordAnswers = async (state: ThreadState, review: Review) => {
  const round = review.rounds.at(-1)
  if (!round?.asked || round.answers) {
    return review
  }
  const answers = await latestAnswers(state, round)
  if (!answers) {
    return review
  }
  const updated = { ...review, rounds: [...review.rounds.slice(0, -1), { ...round, answers }] }
  await save(state, updated)
  return updated
}
