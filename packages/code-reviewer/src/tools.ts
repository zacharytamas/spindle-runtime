import { defineTool } from "@standardagents/spec"
import type { ThreadState, ToolResult } from "@standardagents/spec"
import { z } from "zod"
import { conclude, conclusion } from "#code-reviewer/conclude.ts"
import * as git from "#code-reviewer/git.ts"
import { methodologies } from "#code-reviewer/methodologies.ts"
import {
  answers as answersSchema,
  finding,
  MAX_OPERATOR_QUESTIONS,
  MAX_QUESTIONS,
  MAX_ROUNDS,
  question,
  requiredSchema,
  STATE_KEY,
} from "#code-reviewer/review.ts"
import type {
  Finding,
  FindingInput,
  Location,
  Question,
  QuestionInput,
  Review,
  Round,
  Snapshot,
} from "#code-reviewer/review.ts"

const MAX_OUTPUT_CHARS = 60_000
const ANSWER_PAGE = 50
const MAX_DRIFT = 200
// Spindle refuses a final result over 1 MiB, after the session has already stopped. Stay well below it.
const MAX_RESULT_BYTES = 512 * 1024
const MAX_READ_LINES = 400
const MAX_SEARCH_LINES = 200

const success = (result: string): ToolResult => ({ status: "success", result })
const refuse = (error: string): ToolResult => ({ status: "error", error, result: error })

class RefusedError extends Error {
  override name = "RefusedError"
}

// Every tool body runs through here, so expected refusals reach the model as retryable errors.
const guarded =
  <A>(run: (state: ThreadState, args: A) => Promise<string>) =>
  async (state: ThreadState, args: A): Promise<ToolResult> => {
    try {
      return success(await run(state, args))
    } catch (error) {
      if (error instanceof RefusedError || error instanceof git.GitError) {
        return refuse(error.message)
      }
      throw error
    }
  }

const settings = (state: ThreadState) => {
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
    interview: parsed.data.config?.interview ?? true,
  }
}

const load = async (state: ThreadState) => (await state.getValue<Review>(STATE_KEY)) ?? undefined
const save = (state: ThreadState, review: Review) => state.setValue(STATE_KEY, review)

const open = (review: Review) => git.openRepo(review.snapshot.root)

const resolveTarget = (repo: git.Repo, input: Snapshot["target"]) => {
  switch (input.target) {
    case "staged": {
      const head = git.revision(repo, "HEAD^{commit}")
      return { base: head ?? repo.emptyTree, head: git.snapshot(repo, false), history: head ?? repo.emptyTree }
    }
    case "commit": {
      const head = git.commit(repo, input.commit ?? "HEAD")
      return { base: git.revision(repo, `${head}^1`) ?? repo.emptyTree, head, history: head }
    }
    case "branch": {
      const base = git.mergeBase(repo, git.commit(repo, input.base ?? "origin/HEAD"), git.commit(repo, "HEAD"))
      return { base, head: git.snapshot(repo, true), history: git.commit(repo, "HEAD") }
    }
    default: {
      const head = git.revision(repo, "HEAD^{commit}")
      return { base: head ?? repo.emptyTree, head: git.snapshot(repo, true), history: head ?? repo.emptyTree }
    }
  }
}

// The first inspection fixes the reviewed content. Later reads use the stored trees, so edits made while the host
// answers questions cannot change what was reviewed.
const ensureReview = async (state: ThreadState) => {
  const existing = await load(state)
  if (existing) {
    return { review: existing, repo: open(existing) }
  }
  const { workspace, input } = settings(state)
  const repo = git.openRepo(workspace)
  const target = { ...input, target: input.target ?? "worktree" }
  const { base, head, history } = resolveTarget(repo, target)
  const worktree = target.target !== "commit" && target.target !== "staged"
  // Filtered files: with the project's filters off, their working bytes are not what Git stores, so they are excluded.
  // A deletion compares stored content only, so it stays reviewable.
  const all = git.changedFiles(repo, base, head)
  const unfiltered = worktree
    ? git.filtered(
        repo,
        all.filter((file) => file.status !== "deleted").map((file) => file.path),
      )
    : []
  const changed = all.filter((file) => !unfiltered.includes(file.path))
  const files = changed.map((file) => file.path)
  const renamed = Object.fromEntries(
    changed.flatMap((file) => (file.from === undefined ? [] : [[file.path, file.from]])),
  )
  const outside = [
    ...(target.target === "commit" ? [] : git.dirtySubmodules(repo, target.target === "staged")),
    ...unfiltered,
  ]
  const review: Review = {
    snapshot: { target, root: repo.root, base, head, history, files, renamed, outside },
    viewed: [],
    methodologies: [],
    rounds: [],
  }
  await save(state, review)
  return { review, repo }
}

const viewing = async (state: ThreadState, review: Review, files: readonly string[]) => {
  const fresh = files.filter((file) => review.snapshot.files.includes(file) && !review.viewed.includes(file))
  if (fresh.length > 0) {
    await save(state, { ...review, viewed: [...review.viewed, ...fresh] })
  }
}

const numbered = (text: string, start: number) =>
  text
    .split("\n")
    .map((line, index) => `${start + index}\t${line}`)
    .join("\n")

// A file's lines, without the empty entry a final newline leaves. An empty file has none.
const linesOf = (text: string) => (text === "" ? [] : (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n"))

const capped = (text: string, hint: string) =>
  text.length <= MAX_OUTPUT_CHARS
    ? text
    : `${text.slice(0, MAX_OUTPUT_CHARS)}\n[cut at ${MAX_OUTPUT_CHARS} of ${text.length} characters. ${hint}]`

const inspectChanges = defineTool({
  description:
    "Fix the review target and list the changed files with line counts. Call this first. The listed revision is what you review, even if the files change later.",
  args: z.object({}),
  execute: guarded(async (state) => {
    const { review, repo } = await ensureReview(state)
    const { snapshot } = review
    const files = git
      .changedFiles(repo, snapshot.base, snapshot.head)
      .filter((file) => snapshot.files.includes(file.path))
    const rows = files.map((file) => {
      const counts = file.added === null ? "binary" : `+${file.added} -${file.removed}`
      return `${file.status}\t${counts}\t${file.from ? `${file.from} -> ` : ""}${file.path}`
    })
    const catalog = [...methodologies.values()].map((item) => `- ${item.name}: ${item.description}`)
    return [
      `Reviewing ${snapshot.target.target} (base ${snapshot.base.slice(0, 12)}, head ${snapshot.head.slice(0, 12)}).`,
      rows.length === 0 ? "No changes." : `${rows.length} changed files:\n${rows.join("\n")}`,
      snapshot.outside.length === 0
        ? ""
        : `Not reviewable here: ${snapshot.outside.join(", ")}. These are submodules with uncommitted edits or files that pass through a Git filter. Say so in the review.`,
      `Methodologies you can load with load_methodology:\n${catalog.join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n")
  }),
})

// A not-reviewable path, or a file inside a not-reviewable submodule.
const unreviewable = (snapshot: Snapshot, name: string) =>
  snapshot.outside.some((file) => name === file || name.startsWith(`${file}/`))

const readDiff = defineTool({
  description:
    "Read the reviewed diff, for one file or the whole change. Long output is cut; read files one at a time then.",
  args: z.object({ path: z.string().optional().describe("A changed file. Omit for the whole change.") }),
  execute: guarded(async (state, { path }) => {
    const { review, repo } = await ensureReview(state)
    const { snapshot } = review
    // A submodule can be both: its commit change is reviewable, its own uncommitted edits are not.
    if (path !== undefined && snapshot.outside.includes(path) && !snapshot.files.includes(path)) {
      throw new RefusedError(`${path} is not reviewable here. Report it as such.`)
    }
    if (path !== undefined && !snapshot.files.includes(path)) {
      throw new RefusedError(`${path} is not a changed file. Pick one listed by inspect_changes, or omit path.`)
    }
    if (snapshot.files.length === 0) {
      return "No differences."
    }
    // Only the reviewable files: a filtered file's raw bytes would show a change that Git would not store.
    const from = path === undefined ? undefined : snapshot.renamed[path]
    const files =
      path === undefined
        ? snapshot.files.flatMap((file) => [file, snapshot.renamed[file] ?? []].flat())
        : [path, ...(from === undefined ? [] : [from])]
    const text = git.diff(repo, snapshot.base, snapshot.head, files, snapshot.outside)
    if (text.length <= MAX_OUTPUT_CHARS) {
      await viewing(state, review, path === undefined ? review.snapshot.files : [path])
      return text || "No differences."
    }
    return capped(text, "Read one file at a time.")
  }),
})

const readFile = defineTool({
  description: `Read numbered lines of a file as reviewed (head) or as it was before the change (base). At most ${MAX_READ_LINES} lines per call.`,
  args: z.object({
    path: z.string().min(1),
    version: z.enum(["head", "base"]).optional().describe("head (default) or base"),
    start: z.number().int().min(1).optional(),
    end: z.number().int().min(1).optional(),
  }),
  execute: guarded(async (state, { path, version = "head", start = 1, end }) => {
    const { review, repo } = await ensureReview(state)
    const tree = version === "head" ? review.snapshot.head : review.snapshot.base
    const name = git.canonical(repo, tree, path)
    if (version === "head" && name !== undefined && unreviewable(review.snapshot, name)) {
      throw new RefusedError(`${path} is not reviewable here. Its reviewed bytes are not what Git would store.`)
    }
    const text = name === undefined ? undefined : git.blob(repo, tree, name)
    if (text === undefined) {
      throw new RefusedError(`${path} is not a file in the ${version} version.`)
    }
    const lines = linesOf(text)
    if (lines.length === 0) {
      await viewing(state, review, [path])
      return `${path} (${version}) is empty.`
    }
    if (start > lines.length || (end !== undefined && end < start)) {
      throw new RefusedError(`${path} has ${lines.length} lines. Ask for a range from 1 to ${lines.length}.`)
    }
    await viewing(state, review, [path])
    const last = Math.min(end ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1, lines.length)
    const body = numbered(lines.slice(start - 1, last).join("\n"), start)
    return capped(`${path} (${version}, lines ${start}-${last} of ${lines.length})\n${body}`, "Read fewer lines.")
  }),
})

const search = defineTool({
  description:
    "Search the reviewed version of the whole repository with an extended regular expression. Use it to find callers, related code and existing helpers.",
  args: z.object({
    pattern: z.string().min(1),
    paths: z.array(z.string()).optional().describe("Limit to these paths or globs, for example src/ or *.ts"),
  }),
  execute: guarded(async (state, { pattern, paths = [] }) => {
    const { review, repo } = await ensureReview(state)
    // Matches in not-reviewable files would show bytes the review cannot vouch for.
    const hits = git.grep(repo, review.snapshot.head, pattern, paths, review.snapshot.outside)
    if (hits.length === 0) {
      return "No matches."
    }
    const shown = hits.slice(0, MAX_SEARCH_LINES).join("\n")
    const listed =
      hits.length > MAX_SEARCH_LINES
        ? `${shown}\n[${hits.length - MAX_SEARCH_LINES} more matches. Narrow the search.]`
        : shown
    return capped(listed, "Narrow the search.")
  }),
})

const history = defineTool({
  description:
    "Show recent commits that touched a file before this change. Use it to learn why existing code is the way it is.",
  args: z.object({ path: z.string().min(1), limit: z.number().int().min(1).max(30).optional() }),
  execute: guarded(async (state, { path, limit = 10 }) => {
    const { review, repo } = await ensureReview(state)
    return git.log(repo, review.snapshot.history, path, limit) || "No history."
  }),
})

const loadMethodology = defineTool({
  description: "Load one review methodology by name. Load only those that fit this change.",
  args: z.object({ name: z.string().min(1) }),
  execute: guarded(async (state, { name }) => {
    const methodology = methodologies.get(name)
    if (!methodology) {
      throw new RefusedError(`No methodology ${name}. Available: ${[...methodologies.keys()].join(", ")}.`)
    }
    const { review } = await ensureReview(state)
    if (!review.methodologies.includes(name)) {
      await save(state, { ...review, methodologies: [...review.methodologies, name] })
    }
    return methodology.body
  }),
})

// A location must name real lines, in the reviewed version or, for removed code, the base version.
const checkLocation = (repo: git.Repo, snapshot: Snapshot, location: Location) => {
  if (location.end < location.start) {
    return `${location.path}: end ${location.end} is before start ${location.start}`
  }
  for (const tree of [snapshot.head, snapshot.base]) {
    const name = git.canonical(repo, tree, location.path)
    if (name !== undefined && unreviewable(snapshot, name)) {
      return `${location.path} is not reviewable here. Mention it in uncertainties instead.`
    }
    const text = name === undefined ? undefined : git.blob(repo, tree, name)
    // An empty file has no lines, so line 1 names the file itself.
    if (text !== undefined && location.end <= Math.max(1, linesOf(text).length)) {
      return undefined
    }
  }
  return `${location.path}:${location.start}-${location.end} does not exist in the reviewed or base version`
}

const checkFindings = (repo: git.Repo, snapshot: Snapshot, findings: readonly FindingInput[]) => {
  const problems = findings.flatMap((item) => checkLocation(repo, snapshot, item.location) ?? [])
  if (problems.length > 0) {
    throw new RefusedError(`Fix these locations and call again:\n${problems.join("\n")}`)
  }
}

const stage = (findings: readonly Finding[], questions: readonly QuestionInput[], interview: boolean): Round => {
  if (!interview) {
    throw new RefusedError("This repository disabled the interview. Record the assessment without questions.")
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
  return { questions: questions.map((item, index) => ({ ...item, id: `${item.audience}-${index + 1}` })), asked: false }
}

const recordAssessment = defineTool({
  description:
    "Record your independent assessment before asking anything. Every changed file must be viewed (read_diff or read_file) or listed in skipped with a reason. Questions go to the implementing agent, which may relay operator questions to the human. Ask only when an answer could change a finding or the verdict; ask nothing when you have what you need. This record cannot be changed later.",
  args: z.object({
    summary: z.string().min(1).describe("What the change does, as you observed it"),
    findings: z.array(finding),
    skipped: z.array(z.object({ path: z.string(), reason: z.string().min(1) })).optional(),
    unverified: z.array(z.string()).optional().describe("Behavior you could not establish from the code"),
    questions: z.array(question).optional(),
  }),
  execute: guarded(async (state, args) => {
    const { review, repo } = await ensureReview(state)
    if (review.assessment) {
      throw new RefusedError("The assessment is already recorded. Continue with finish_review.")
    }
    const skipped = args.skipped ?? []
    const missing = review.snapshot.files.filter(
      (file) => !review.viewed.includes(file) && !skipped.some((item) => item.path === file),
    )
    if (missing.length > 0) {
      throw new RefusedError(`View these changed files or list them in skipped with a reason:\n${missing.join("\n")}`)
    }
    checkFindings(repo, review.snapshot, args.findings)
    const findings: Finding[] = args.findings.map((item, index) => ({
      ...item,
      id: `F${index + 1}`,
      origin: "independent",
    }))
    const questions = args.questions ?? []
    const round = questions.length === 0 ? [] : [stage(findings, questions, settings(state).interview)]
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

const LABEL = {
  host: "For you, the implementing agent. Answer from your own work.",
  operator:
    "For the human operator. Ask them and relay their words, prefixed with 'Operator:'. If you cannot reach them, answer 'unavailable'. Do not answer for them.",
}

// The stop tool takes nothing and cannot fail. Questions were validated when they were staged, so a premature call
// ends the review with an honest incomplete result instead of losing the conversation.
const askHost = defineTool({
  description: "Send the staged questions to the host and wait for the answers. Takes no arguments.",
  args: z.object({}),
  execute: async (state) => {
    const review = await load(state)
    const round = review?.rounds.at(-1)
    if (!review?.assessment || !round || round.asked) {
      await state.stopSession({
        result: JSON.stringify({ status: "incomplete", reason: "ask_host was called with no staged questions." }),
      })
      return success("No staged questions. The review ended incomplete.")
    }
    await save(state, { ...review, rounds: [...review.rounds.slice(0, -1), { ...round, asked: true }] })
    const turn = {
      progress: `Reviewed ${review.snapshot.files.length} files at ${review.snapshot.head.slice(0, 12)}. ${round.questions.length} questions.`,
      questions: round.questions.map((item: Question) => ({
        id: item.id,
        prompt: `[${LABEL[item.audience]}]\n${item.prompt}`,
      })),
    }
    return success(JSON.stringify({ turn }))
  },
})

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
      const matches =
        parsed.success &&
        parsed.data.answers.every((item) => round.questions.some((question) => question.id === item.id))
      return matches ? Object.fromEntries(parsed.data.answers.map((item) => [item.id, item.answer])) : undefined
    }
    if (!hasMore) {
      return undefined
    }
  }
}

const recordAnswers = async (state: ThreadState, review: Review) => {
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

const followUp = defineTool({
  description: `Stage follow-up questions after reading answers, when an answer raised something that could still change a finding. At most ${MAX_ROUNDS} rounds in total. Then call ask_host.`,
  args: z.object({ questions: z.array(question).min(1) }),
  execute: guarded(async (state, { questions }) => {
    const current = await load(state)
    if (!current?.assessment) {
      throw new RefusedError("Record your assessment first.")
    }
    const review = await recordAnswers(state, current)
    const last = review.rounds.at(-1)
    if (!last?.answers) {
      throw new RefusedError(
        "There are no answered questions to follow up on. Use record_assessment for the first round.",
      )
    }
    if (review.rounds.length >= MAX_ROUNDS) {
      throw new RefusedError("No more rounds. Finish the review and list what stays uncertain.")
    }
    const round = stage(current.assessment.findings, questions, settings(state).interview)
    const offset = review.rounds.reduce((sum, item) => sum + item.questions.length, 0)
    const renumbered = round.questions.map((item, index) => ({ ...item, id: `${item.audience}-${offset + index + 1}` }))
    await save(state, { ...review, rounds: [...review.rounds, { questions: renumbered, asked: false }] })
    return "Staged. Call ask_host."
  }),
})

// Files that changed in the working tree after the snapshot. The review stays about the snapshot.
const driftSince = (repo: git.Repo, snapshot: Snapshot) => {
  if (snapshot.target.target === "commit") {
    return []
  }
  const now = git.snapshot(repo, snapshot.target.target !== "staged")
  const changed = now === snapshot.head ? [] : git.changedPaths(repo, snapshot.head, now)
  const submodules = git
    .dirtySubmodules(repo, snapshot.target.target === "staged")
    .filter((file) => !snapshot.outside.includes(file))
  return [...changed, ...submodules]
}

const finishReview = defineTool({
  description:
    "Deliver the final review. Resolve every preliminary finding: keep it, revise it, or withdraw it. Withdraw a defect only on evidence you verified, not on an explanation alone. A clean change gets an approve verdict and a one or two sentence summary.",
  args: conclusion,
  execute: guarded(async (state, args) => {
    const current = await load(state)
    if (!current?.assessment) {
      throw new RefusedError("Record your independent assessment with record_assessment first.")
    }
    const review = await recordAnswers(state, current)
    const pending = review.rounds.at(-1)
    if (pending && !pending.answers) {
      throw new RefusedError(
        pending.asked ? "The host has not answered yet." : "Questions are staged but unsent. Call ask_host.",
      )
    }
    const repo = open(review)
    const concluded = conclude(review, args)
    if (typeof concluded === "string") {
      throw new RefusedError(concluded)
    }
    checkFindings(repo, review.snapshot, concluded.findings)
    const drift = driftSince(repo, review.snapshot)
    const reviewed = {
      ...concluded.reviewed,
      ...(drift.length ? { changedSinceReview: drift.slice(0, MAX_DRIFT) } : {}),
    }
    const result = JSON.stringify({ ...concluded, reviewed })
    const bytes = new TextEncoder().encode(result).length
    if (bytes > MAX_RESULT_BYTES) {
      throw new RefusedError(`The review is ${bytes} bytes. Shorten it below ${MAX_RESULT_BYTES}.`)
    }
    await state.stopSession({ result })
    return "Delivered."
  }),
})

export const tools = {
  inspect_changes: inspectChanges,
  read_diff: readDiff,
  read_file: readFile,
  search_code: search,
  file_history: history,
  load_methodology: loadMethodology,
  record_assessment: recordAssessment,
  follow_up: followUp,
  ask_host: askHost,
  finish_review: finishReview,
}
