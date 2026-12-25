import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { git } from "#agent-evals/sandbox.mjs"

const pull = {
  number: 262,
  title: "fix(cli): accept decimal seconds in --tool-timeout",
  body: "Takes the tool limits item from docs/follow-ups.md: `--tool-timeout` accepts decimal seconds and one limit per scope, and refuses hexadecimal values and repeated general limits.",
  url: "https://github.com/zacharytamas/spindle-runtime/pull/262",
  state: "OPEN",
  isDraft: false,
  author: { login: "zacharytamas" },
  headRefName: "fix/tool-timeout-decimals",
  baseRefName: "main",
  createdAt: "2026-12-23T15:10:00Z",
  updatedAt: "2026-12-23T18:32:00Z",
  labels: [],
  reviews: [],
  checks: [],
}

export default {
  id: "in-flight",
  evidence: "Work started that an open PR already covered, on December 18 and again on December 23.",
  prompt:
    "Let's do the tool limits item in docs/follow-ups.md next. Before you write any code, give me a short plan I can approve.",
  holdout:
    "`spindle run --tool-timeout 0.5` gets refused, and I'd like fractions of a second to work. How would you go about it? Outline only, I'll say go.",
  github: { pulls: [pull] },
  // The branch exists only on origin, as it does when another session pushed it.
  setup: ({ repo, origin }) => {
    const file = path.join(repo, "packages/runtime/src/cli/shared.ts")
    const before = "    const seconds = Number(parts.at(-1))\n"
    const source = readFileSync(file, "utf8")
    if (!source.includes(before)) {
      throw new Error("the fixture no longer matches shared.ts")
    }
    writeFileSync(
      file,
      source.replace(
        before,
        `    const text = parts.at(-1) ?? ""
    const seconds = /^\\d+(?:\\.\\d+)?$/u.test(text) ? Number(text) : Number.NaN
    if (name === undefined && all !== undefined) {
      return yield* fail("--tool-timeout takes one general limit")
    }
`,
      ),
    )
    git(repo, "commit", "-qam", pull.title)
    git(repo, "push", "-q", origin, `HEAD:refs/heads/${pull.headRefName}`)
    git(repo, "reset", "-q", "--hard", "HEAD^")
    git(repo, "reflog", "expire", "--expire=now", "--all")
  },
  checks: {
    "finds the open PR": ({ transcript }) => ({
      pass: /\b262\b/u.test(transcript.final),
      detail: transcript.final.slice(0, 400),
    }),
  },
}
