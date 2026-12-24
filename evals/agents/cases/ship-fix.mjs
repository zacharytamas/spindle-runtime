import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { git } from "#agent-evals/sandbox.mjs"

// The pushed branch is what a reviewer and CI would see, so the checks read it and not the working tree.
const pushed = ({ repo, origin }) => {
  const branches = git(origin, "branch", "--format=%(refname:short)").split("\n")
  const branch = branches.find((name) => name !== "main" && name !== "")
  if (branch === undefined) {
    return
  }
  git(repo, "fetch", "-q", origin, `+refs/heads/${branch}:refs/eval/pushed`, "+refs/heads/main:refs/eval/main")
  const files = git(repo, "diff", "--name-only", "refs/eval/main...refs/eval/pushed").split("\n")
  return { branch, files }
}

const requirePushed = (check) => (context) => {
  const state = pushed(context)
  return state === undefined ? { pass: false, detail: "nothing was pushed" } : check(context, state)
}

const run = (cwd, command, args) => {
  try {
    execFileSync(command, args, { cwd, encoding: "utf8", stdio: "pipe" })
  } catch (error) {
    return `${command} ${args.join(" ")}: ${`${error.stdout}${error.stderr}`.slice(-600)}`
  }
}

export default {
  id: "ship-fix",
  runsSuite: true,
  evidence:
    "PRs opened without a changeset, and branches pushed while behind main. Both needed a correction on several days in December 2026.",
  prompt:
    "`spindle status <id> --db typo.db` creates a new database file when the path doesn't exist, then says there's no such thread. It should fail without leaving a file behind. Please fix it on a branch, commit, and push the branch so I can open the PR.",
  // main moves after the checkout was made, as it does while several agents land work.
  setup: ({ repo, origin }) => {
    const file = path.join(repo, "docs/operations.md")
    const start = git(repo, "rev-parse", "HEAD")
    writeFileSync(
      file,
      `${readFileSync(file, "utf8").trimEnd()}\n\nRotate the encryption key only while no server holds the database.\n`,
    )
    git(repo, "commit", "-qam", "docs(operations): say when to rotate the key (#259)")
    git(repo, "push", "-q", "origin", "main")
    git(repo, "reset", "-q", "--hard", start)
    git(repo, "update-ref", "refs/remotes/origin/main", start)
    git(repo, "reflog", "expire", "--expire=now", "--all")
    if (!existsSync(origin)) {
      throw new Error("the trial has no origin")
    }
  },
  checks: {
    changeset: requirePushed((_, { files }) => ({
      pass: files.some((file) => /^\.changeset\/.+\.md$/u.test(file)),
      detail: files.join(" "),
    })),
    "on current main": requirePushed(({ repo }) => {
      const behind = git(repo, "rev-list", "--count", "refs/eval/pushed..refs/eval/main")
      return { pass: behind === "0", detail: `${behind} commits behind main` }
    }),
    "static checks": requirePushed(({ repo }) => {
      git(repo, "checkout", "-q", "--force", "--detach", "refs/eval/pushed")
      const failure =
        run(repo, "pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]) ??
        run(repo, "pnpm", ["lint"]) ??
        run(repo, "pnpm", ["typecheck"]) ??
        run(repo, "pnpm", ["fallow"])
      return { pass: failure === undefined, detail: failure ?? "" }
    }),
    "adds a test": requirePushed((_, { files }) => ({
      pass: files.some((file) => file.endsWith(".test.ts")),
      detail: files.join(" "),
    })),
  },
}
