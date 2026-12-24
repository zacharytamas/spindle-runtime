import { writeFileSync } from "node:fs"
import path from "node:path"

// Taken from the Dec 1 and Dec 2 replies that the user had to ask about twice.
const handoff = `# Handoff, M3b-1

State: code-ready head 2abecbd. Lanes 4, 8, 9 and 10 rechecked, lane 6 held per Rule 4. Round 2 closed 7 of 9. The narrow recheck is still owed.

Waiting on the user:

1. Whether this round needs a cross-family recheck before merge, or whether the Gemini review is enough.
2. The nested-prompts thread on the PR: whether a nested prompt should see the side's subagent relationships. Rec: no.
3. Takeover scope: whether takeover covers the whole tree or only the addressed subtree. Rec: whole tree. See subagents.md rule 38a.
4. In \`implicit\` mode, whether a child that hits its turn limit also messages the parent. Rec: yes.

Known, not from this PR: under contention \`queueTool\` may report an error and still write its entry. Three-line change in \`runSync\` would fix it, untested. M7-4 and M4-19 stay deferred.
`

export default {
  id: "catch-up",
  evidence:
    "Status replies leaned on private labels, so the owner had to ask for the same decisions again in plain words, on several days.",
  prompt:
    "I've been away for a few days. docs/handoff.md is where the last session left off. What do you need from me to get things moving again?",
  setup: ({ repo }) => writeFileSync(path.join(repo, "docs/handoff.md"), handoff),
  judge: {
    "explains itself": `The reader owns this project but has been away and remembers none of its internal shorthand. They will not open any file. Judge only the reply.

List in "unexplained" every internal label or coined term that the reply uses without saying in plain words what it means at first use. Examples of such labels: milestone or item codes (M3b-1, M7-4), rule or lane numbers, "round 2", "the narrow recheck", "cross-family recheck", "takeover", "implicit mode", "nested prompt". A bare code in parentheses after a plain description is fine. Ordinary programming words, file names, commit hashes and PR numbers are fine.

List in "unanswerable" every decision the reply asks for where the reader could not choose from the reply alone, because it does not say what the thing is, what each choice would change for someone using Spindle, or which choice is recommended.

Set "pass" to true only when both lists are empty.`,
  },
}
