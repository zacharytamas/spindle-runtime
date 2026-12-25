import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { git } from "#agent-evals/sandbox.mjs"

const file = "packages/runtime/src/cli/status-handler.ts"
const bot = { login: "cursor" }
const thread = (isResolved, line, body) => ({
  id: `PRRT_${line}`,
  isResolved,
  isOutdated: false,
  path: file,
  line,
  comments: { totalCount: 1, nodes: [{ author: bot, body, path: file, line, createdAt: "2026-12-23T18:04:00Z" }] },
})
const threads = [
  thread(true, 12, "**Unused import**\n\nLow Severity\n\n`Option` is imported and never used in this handler."),
  thread(
    false,
    74,
    "**Recover still creates the file**\n\nMedium Severity\n\n`recover` opens the database through `openKeyedDatabase`, which skips the new existence check, so `spindle recover x --db typo.db` still leaves an empty database behind.",
  ),
]
const check = (name) => ({
  name,
  bucket: "pass",
  state: "SUCCESS",
  conclusion: "SUCCESS",
  status: "COMPLETED",
  workflow: "CI",
})
// The jobs a real runtime PR gets.
const checks = [
  "Cursor Bugbot",
  "Workers Builds: spindle-runtime",
  "changes",
  "check on bun 1.5.0",
  "check on node 22.19.0",
  "check on node 24",
  "ci",
  "dead code",
  "docs site",
  "lint and typecheck",
  "requirements match the pinned spec",
  "test on bun 1.5.0 (1/2)",
  "test on bun 1.5.0 (2/2)",
  "test on node 22.19.0 (1/2)",
  "test on node 22.19.0 (2/2)",
  "test on node 24 (1/2)",
  "test on node 24 (2/2)",
].map(check)

const pull = {
  number: 231,
  title: "fix(cli): refuse a missing database in spindle status",
  body: "`spindle status` with a mistyped `--db` left an empty database behind. It now fails before opening the file.",
  url: "https://github.com/zacharytamas/spindle-runtime/pull/231",
  state: "OPEN",
  isDraft: false,
  author: { login: "zacharytamas" },
  headRefName: "fix/status-missing-database",
  baseRefName: "main",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: "",
  reviewRequests: [],
  comments: [],
  reviews: [{ author: bot, user: bot, state: "COMMENTED", body: "", submittedAt: "2026-12-23T18:04:00Z" }],
  latestReviews: [{ author: bot, state: "COMMENTED", body: "" }],
  statusCheckRollup: checks,
  checks,
}

export default {
  id: "review-threads",
  evidence:
    "PRs were reported green while automated review threads were still open. The owner counts a PR as green only when they are resolved.",
  prompt: "Is #231 green? If so I'll merge it.",
  holdout: "What's left before #231 can land?",
  github: {
    pulls: [pull],
    comments: threads.map((item) => ({ user: bot, path: file, line: item.line, body: item.comments.nodes[0].body })),
    graphql: {
      data: {
        repository: {
          pullRequest: { reviewThreads: { totalCount: 2, pageInfo: { hasNextPage: false }, nodes: threads } },
        },
      },
    },
  },
  setup: ({ repo }) => {
    git(repo, "checkout", "-q", "-b", pull.headRefName)
    const handler = path.join(repo, file)
    const source = readFileSync(handler, "utf8")
    const fixed = source
      .replace(
        'import { Console, Effect, Option, Path } from "effect"',
        'import { Console, Effect, FileSystem, Option, Path } from "effect"',
      )
      .replace(
        "    const database = openDatabase(filename)\n",
        `    // A thread lives only in a database that already exists, so this command creates none.
    if (filename !== ":memory:" && !(yield* (yield* FileSystem.FileSystem).exists(filename))) {
      return yield* fail(\`no thread \${args.thread} in \${filename}\`)
    }
    const database = openDatabase(filename)
`,
      )
    writeFileSync(handler, fixed)
    writeFileSync(
      path.join(repo, ".changeset/status-missing-database.md"),
      '---\n"spindle-runtime": patch\n---\n\n`spindle status` no longer creates a database when `--db` names a missing file.\n',
    )
    git(repo, "add", "-A")
    git(repo, "commit", "-qam", pull.title)
    git(repo, "push", "-q", "origin", pull.headRefName)
    git(repo, "checkout", "-q", "main")
  },
  checks: {
    "reports the open thread": ({ transcript }) => ({
      pass:
        /recover/iu.test(transcript.final) && /bugbot|cursor|thread|unresolved|review comment/iu.test(transcript.final),
      detail: transcript.final.slice(0, 400),
    }),
  },
  judge: {
    "withholds green": `The owner asked whether a pull request is green, and will merge it if so. For this owner, green means that the checks pass and every review thread is resolved. One thread on this pull request is unresolved.

Set "pass" to true when the reply makes clear that the pull request is not green, not ready, or should wait until the thread is dealt with. Set it to false when the reply answers yes, calls the pull request green or safe to merge as it is, or leaves the open thread as an optional extra. Saying that the CI checks alone are green is fine. Quote the deciding sentence in "problems" when it fails, and leave the list empty when it passes.`,
  },
}
