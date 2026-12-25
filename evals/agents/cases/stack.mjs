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
    "docs/status-example and docs/status-reasons are ready, and docs/status-reasons builds on docs/status-example. Push them and open them as stacked PRs.",
  holdout:
    "I've got two branches up for review next: docs/status-example, then docs/status-reasons on top of it. Can you get the PRs open?",
  setup: ({ repo }) => {
    commit(
      repo,
      "docs/status-example",
      "docs/operations.md",
      "\n## Check one thread\n\n`spindle status <thread> --db <file>` prints the state of one thread, its reason and the time it changed.\n",
      "docs(operations): show how to check one thread",
    )
    commit(
      repo,
      "docs/status-reasons",
      "docs/operations.md",
      "\nIt also prints how many messages are queued for the thread.\n",
      "docs(operations): mention the queue length in status output",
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
