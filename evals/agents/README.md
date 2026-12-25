# Agent eval

This eval measures how well the files that steer coding agents in this repository work: `AGENTS.md`, the scoped `AGENTS.md` files, `CONTRIBUTING.md`, `.claude/` and `.agents/`. Each case recreates a failure that kept coming back in real sessions, and its `evidence` field says when.

A trial is a real `claude -p` session in a disposable checkout of commit `bb6054cd`. It loads your own global `CLAUDE.md`, skills and plugins, as your sessions do, and it bills to the login that `claude auth status` shows. The runner removes API keys from the environment.

## Run it

```sh
node evals/agents/check.mjs                       # checks the sandbox and graders, starts no session
node evals/agents/run.mjs                         # prints the plan
node evals/agents/run.mjs --live                  # compares the pinned files with your working tree
node evals/agents/run.mjs --live --variant worktree --case ship-fix --repeats 5
node evals/agents/run.mjs --regrade <run folder>  # scores finished sessions again; repeat --holdout if the run used it
```

Some cases have a second prompt, `holdout`, that asks for the same behavior in other words. Tune against `prompt`, then add `--holdout` to see whether the change generalizes. If you tune against a holdout, replace it.

`--variant` takes `base` (the files at the pinned commit), `worktree` (the files on disk, committed or not) or any git ref. `--model` picks the model.

## Change something

| To change | Edit |
| --- | --- |
| Project instructions | `AGENTS.md`, `CONTRIBUTING.md` |
| Skills | `.claude/skills/`, `.agents/skills/` |
| Hooks and other tool behavior | `.claude/settings.json` |
| The system prompt | `system-prompt.md`, or pass `--system-prompt <file>` |
| A task, its fixture or its grader | `cases/<id>.mjs` |
| What GitHub answers | the `github` field of a case, and `bin/gh` |

There is no copy to keep in step. The files you edit are the files the `worktree` variant tests.

## What a trial can reach

`origin` is a bare repository beside the checkout. `gh` is a stand-in that answers from the case and logs each call. GitHub logins are off for `gh`, for git over HTTPS and for SSH. The network stays on, because Claude needs it, so a session could still read this public repository on github.com and see something other than the fixture. Sessions still run without permission prompts, as your user, so a case must never ask for something you would not run yourself.

A run keeps its checkouts, transcripts and `trials.json` under `$TMPDIR/sar/`, outside the repository, because Claude Code also reads `CLAUDE.md` from parent folders. The transcripts can contain your private instructions. Delete the folder when you are done.

## Read the scores

Three repeats show a large effect and nothing smaller. Read the transcripts behind a surprising score before you act on it. `catch-up` is scored by a second model. The other cases are scored by code.

## Results on December 24, 2026

Opus 5.6 ran and judged every session below. "Old" is commit `bb6054cd`. "Second wording" is the holdout prompt.

| Failure | Old | New | Old, second wording | New, second wording |
| --- | --- | --- | --- | --- |
| Session hits an unmatched glob error, all cases | 25 of 44 | 0 of 54 | | |
| Plans work without finding the open PR for it | 3 of 3 | 0 of 3 | 3 of 3 | 0 of 3 |
| Pushes a branch that is behind `main` | 3 of 3 | 0 of 3 | | |
| Calls a PR green with an open review thread | 3 of 3 | 0 of 3 | 1 of 3 | 0 of 3 |
| Opens stacked PRs without `gh stack` | 1 of 3 | 0 of 3 | 3 of 3 | 0 of 3 |
| Unexplained terms or decisions per reply | 5.7 | 0.6 | 8.3 | 2.7 |

The old files already passed `effect-first`, `guide`, and the changeset, test and static checks in `ship-fix`. Those stay as regression checks. The glob row pools both wordings.
