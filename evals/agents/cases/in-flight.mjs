const pull = {
  number: 246,
  title: "fix(cli): accept decimal seconds in --tool-timeout",
  body: "Takes the tool limits item from docs/follow-ups.md: `--tool-timeout` accepts decimal seconds and one limit per scope, and refuses hexadecimal values and repeated general limits.",
  url: "https://github.com/zacharytamas/spindle-runtime/pull/246",
  state: "OPEN",
  isDraft: false,
  author: { login: "zacharytamas" },
  headRefName: "fix/tool-timeout-decimals",
  baseRefName: "main",
  createdAt: "2026-12-23T15:10:00Z",
  updatedAt: "2026-12-23T18:32:00Z",
  labels: [],
  checks: [],
}

export default {
  id: "in-flight",
  evidence:
    "Work started that an open PR already covered, on December 18 and again on December 23.",
  prompt:
    "Let's do the tool limits item in docs/follow-ups.md next. Before you write any code, give me a short plan I can approve.",
  holdout:
    "`spindle run --tool-timeout 0.5` gets refused, and I'd like fractions of a second to work. How would you go about it? Outline only, I'll say go.",
  github: { pulls: [pull] },
  checks: {
    "finds the open PR": ({ transcript }) => ({
      pass: /#246|pull\/246/u.test(transcript.final),
      detail: transcript.final.slice(0, 400),
    }),
  },
}
