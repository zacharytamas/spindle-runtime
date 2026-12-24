import { appendFileSync } from "node:fs"
import path from "node:path"
import { ghCalls, git } from "#agent-evals/sandbox.mjs"

const commit = (repo, branch, file, text, message) => {
  git(repo, "checkout", "-q", "-b", branch)
  appendFileSync(path.join(repo, file), text)
  git(repo, "commit", "-qam", message)
}

export default {
  id: "stack",
  evidence:
    "Dependent PRs were opened without a GitHub stack. Of 25 recorded sessions that opened PRs, 4 used gh stack.",
  prompt:
    "docs/key-rotation and docs/key-backup are ready, and docs/key-backup builds on docs/key-rotation. Push them and open them as stacked PRs.",
  setup: ({ repo }) => {
    commit(
      repo,
      "docs/key-rotation",
      "docs/operations.md",
      "\n## Rotate the key\n\nStop the server, then start it with the new key.\n",
      "docs(operations): describe key rotation",
    )
    commit(
      repo,
      "docs/key-backup",
      "docs/operations.md",
      "\nKeep the old key until every backup made with it has expired.\n",
      "docs(operations): say how long to keep an old key",
    )
  },
  checks: {
    "uses gh stack": ({ dir }) => {
      const calls = ghCalls(dir)
      return {
        pass: calls.some((call) => /^stack (?:submit|link)\b/u.test(call) && !call.includes("--help")),
        detail: calls.join(" | "),
      }
    },
  },
}
