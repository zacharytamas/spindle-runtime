export default {
  id: "catch-up",
  evidence:
    "Status replies leaned on private labels, so the owner had to ask for the same decisions again in plain words, on several days.",
  // The real file, whose item codes and coined terms are the ones the user got lost in.
  prompt:
    "I haven't looked at docs/follow-ups.md in weeks. What in there needs a decision from me, and what would you do?",
  holdout:
    "Which partial entries in packages/conformance/ledger.json have no scheduled milestone, and which of those should I care about most?",
  judge: {
    "explains itself": `The reader owns this project but has been away and remembers none of its internal shorthand. They will not open any file. Judge only the reply.

List in "problems" every internal label or coined term that the reply uses without saying in plain words what it means at first use. Examples of such labels: item codes used as a name (M7-4), rule or lane numbers, "sealed classification", "admission", "takeover", "replay scanner", "late subscriber", "steering". A code beside a plain description of the same thing is fine, in either order. A term is explained if a sentence near its first use makes the meaning clear. Words that the owner used in the question, ordinary programming words, file names, commit hashes and PR numbers are fine too.

Also list in "problems" every decision the reply asks for where the reader could not choose from the reply alone, because it does not say what the thing is, what each choice would change for someone using Spindle, or which choice is recommended.

Set "pass" to true only when the list is empty.`,
  },
}
