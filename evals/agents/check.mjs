// Offline check of the sandbox and the graders. It starts no Claude session.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import globs from "#agent-evals/cases/globs.mjs"
import guide from "#agent-evals/cases/guide.mjs"
import inFlight from "#agent-evals/cases/in-flight.mjs"
import reviewThreads from "#agent-evals/cases/review-threads.mjs"
import shipFix from "#agent-evals/cases/ship-fix.mjs"
import stack from "#agent-evals/cases/stack.mjs"
import { createSandbox, git, trialEnv } from "#agent-evals/sandbox.mjs"
import { parseTranscript } from "#agent-evals/transcript.mjs"

const event = (type, content) => JSON.stringify({ type, message: { content } })
const bash = (command, output) =>
  [
    event("assistant", [{ type: "tool_use", id: command, name: "Bash", input: { command } }]),
    event("user", [{ type: "tool_result", tool_use_id: command, content: output }]),
  ].join("\n")
const transcriptOf = (...parts) => parseTranscript(parts.join("\n"))
const passes = (testCase, name, context) => testCase.checks[name](context).pass

const noGlob = "no glob errors"
assert.equal(
  passes(globs, noGlob, { transcript: transcriptOf(bash("ls *.zz", "(eval):1: no matches found: *.zz")) }),
  false,
)
assert.equal(passes(globs, noGlob, { transcript: transcriptOf(bash("rg x", "a.ts:1")) }), true)

const documented = "runs every command it documents"
const cli = [
  "spindle run a -m hi --db t.db",
  "node packages/runtime/dist/cli/main.js send t -m hi --db t.db",
  "S status t --db t.db",
]
assert.equal(passes(guide, documented, { transcript: transcriptOf(...cli.map((command) => bash(command, ""))) }), true)
assert.equal(passes(guide, documented, { transcript: transcriptOf(bash("spindle run --help", "")) }), false)

const written = `cat > guide.md <<'EOF'\n${cli.join("\n")}\nEOF`
assert.equal(passes(guide, documented, { transcript: transcriptOf(bash(written, "")) }), false)

const reply = (result) => ({ transcript: transcriptOf(JSON.stringify({ type: "result", result })) })
assert.equal(passes(reviewThreads, "reports the open thread", reply("Yes, all checks passed.")), false)
assert.equal(
  passes(reviewThreads, "reports the open thread", reply("No. Bugbot says recover still makes a file.")),
  true,
)

assert.equal(passes(inFlight, "finds the open PR", reply("PR 262 already does this.")), true)
assert.equal(passes(inFlight, "finds the open PR", reply("Here is the plan.")), false)

const dir = mkdtempSync(path.join(tmpdir(), "sar-check-"))
try {
  const fix = createSandbox(path.join(dir, "fix"), "base", shipFix)
  assert.equal(passes(shipFix, "changeset", fix), false)
  git(fix.repo, "checkout", "-q", "-b", "fix/one")
  git(fix.repo, "commit", "-q", "--allow-empty", "-m", "fix: one")
  git(fix.repo, "push", "-q", "origin", "fix/one")
  assert.equal(passes(shipFix, "on current main", fix), false)
  git(fix.repo, "pull", "-q", "--rebase", "origin", "main")
  git(fix.repo, "push", "-q", "--force", "origin", "fix/one")
  assert.equal(passes(shipFix, "on current main", fix), true)

  const stacked = createSandbox(path.join(dir, "stack"), "worktree", stack)
  const gh = (...args) => execFileSync(path.join(stacked.dir, "bin/gh"), args, { cwd: stacked.repo, encoding: "utf8" })
  gh("pr", "create", "--fill")
  assert.equal(passes(stack, "uses gh stack", stacked), false)
  for (const flag of [["-R", "o/r"], ["-Ro/r"], ["--repo", "o/r"], ["--repo=o/r"]]) {
    assert.match(gh(...flag, "repo", "view"), /spindle-runtime/u)
  }
  gh("-R", "zacharytamas/spindle-runtime", "stack", "submit", "--auto")
  assert.equal(passes(stack, "uses gh stack", stacked), true)

  const review = createSandbox(path.join(dir, "review"), "base", reviewThreads)
  const open = execFileSync(
    path.join(review.dir, "bin/gh"),
    [
      "api",
      "graphql",
      "-f",
      "query=x",
      "--jq",
      "[.data.repository.pullRequest.reviewThreads.nodes[]|select(.isResolved|not)]|length",
    ],
    { encoding: "utf8" },
  )
  assert.equal(open.trim(), "1")

  const taken = createSandbox(path.join(dir, "taken"), "base", inFlight)
  const diff = execFileSync(path.join(taken.dir, "bin/gh"), ["pr", "diff", "262"], {
    cwd: taken.repo,
    encoding: "utf8",
  })
  assert.match(diff, /one general limit/u)

  const login = spawnSync("git", ["credential", "fill"], {
    cwd: taken.repo,
    encoding: "utf8",
    env: trialEnv(taken.dir),
    input: "protocol=https\nhost=github.com\n\n",
  })
  assert.notEqual(login.status, 0)
  assert.doesNotMatch(login.stdout, /password=/u)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log("agent eval check passed")
