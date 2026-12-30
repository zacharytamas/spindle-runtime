# standardagent-code-reviewer

## 0.2.4

### Patch Changes

- 1e7dad7: Declare how to register the reviewer, so `spindle add standardagent-code-reviewer` can set it up.
- Updated dependencies [1e7dad7]
  - spindle-runtime@0.5.0

## 0.2.3

### Patch Changes

- c555741: Read several files per step when a change is too large for one result. The reviewer used to fall back to one file per step, so a review of dozens of files could reach its step limit or the call's time limit before it finished. A file whose own diff is too large is still read by itself, in pages.
- 4f23680: Deliver a review that runs long instead of losing it. The reviewer keeps its last eight steps for recording and delivering, and a review that still uses every step now ends `incomplete` with its recorded findings. It used to fail with `no_result`.
- Updated dependencies [f045c54]
- Updated dependencies [7b82a1c]
- Updated dependencies [7b82a1c]
  - spindle-runtime@0.4.2

## 0.2.2

### Patch Changes

- 617ffef: Stop a running Git command when Spindle stops the review, for example at `spindle mcp --timeout`. Before, Git could keep running on its own. Tools can read `SPINDLE_WORKER_GROUP` to learn that Spindle ends their process group with the call.
- Updated dependencies [a516cc8]
- Updated dependencies [6c8449b]
- Updated dependencies [255bb95]
- Updated dependencies [d8f8699]
- Updated dependencies [617ffef]
- Updated dependencies [99920cd]
- Updated dependencies [cd98ad1]
- Updated dependencies [86b7832]
- Updated dependencies [cdfbf62]
  - spindle-runtime@0.4.1

## 0.2.1

### Patch Changes

- f9a58c7: Say which files the reviewer is reading while a review runs, without revealing what it has found.
- Updated dependencies [356443f]
- Updated dependencies [f9a58c7]
- Updated dependencies [f9a58c7]
  - spindle-runtime@0.4.0

## 0.2.0

### Minor Changes

- 4072a3e: Review coverage now comes only from `read_diff`. A whole-change diff that fits covers every readable file, and a cut one covers none. Large files are read in pages and count once every page is delivered. `read_file` and `search_code` never count. Every readable file must be fully read or skipped with a reason before the assessment. `approve` and `approve_with_comments` require every readable file fully read, while `request_changes` and `inconclusive` do not. Binary files are reported as unsupported, and the result reports `reviewed.coverage`.
- 1b71f2d: A review that cannot finish now ends with an `incomplete` result instead of losing its work. The result gives a `reason`, keeps the recorded assessment as `preliminary` with no verdict, lists the `interview`, and includes `reviewed` once the target was fixed. Long text and lists are shortened to keep the result under 512 KiB and marked `truncated`. The reviewer ends this way by calling `stop_review`, or when `ask_host` has no staged questions. A reviewer that is merely undecided still finishes with `inconclusive`. The private snapshot is now removed after any delivered complete or incomplete result, and kept while the reviewer can still retry a refused call.
- 1b68f47: Add `tests`, `concurrency`, `security` and `structure` methodologies alongside `correctness`. Repository settings gain `methodologies` (required before assessment), `guidelines` (bounded review material) and `max_rounds` (0 to 3, default 2, with `interview = false` taking precedence). The prompt now asks neutral questions and treats repository content as data.
- ff11e4e: Install the reviewer from npm with `npm install spindle-runtime standardagent-code-reviewer` in a project directory with an empty `agents/` folder, then register `agent = "standardagent-code-reviewer/code_reviewer"` with that directory as `project`. The package ships compiled JavaScript and its methodologies, so it runs on Node as well as Bun. It needs `spindle-runtime` and `@standardagents/spec` as peers and takes its provider from `spindle-runtime/openai-compatible`.
- 17ac917: The reviewer now treats material duplication of a shared rule, policy scattered across unrelated layers, unnecessary indirection, and state that must be kept in step in several places as blockers when a concrete simpler alternative exists, even at low or medium severity. Before blocking on one, it asks the host one neutral question: what, if anything, would change with that alternative. A specific binding constraint justifies the design; preference or speculative future use does not. It skips the question when the repository already settles it, the finding is a demonstrated defect, or interviews are disabled.
- 2f7b4c4: Withhold credential-like files from every read surface. The reviewer lists their names and reasons, but never shows their contents in inspection, diffs, file reads or searches, and leaves uncommitted working copies out of the private snapshot. The result reports them in `reviewed.withheld`.
- b82ba99: The code reviewer now checks every resolution against the evidence and the interview. An answer can no longer withdraw, downgrade or reclassify a defect. A defect whose risk the host or operator accepts stays in the review, with their answer recorded. A resolution resting on a host or operator claim must cite the `answerId` of an answered question about that finding, and blank, `unknown` or `unavailable` answers settle nothing. The verdict must match the findings that stand: `approve` allows only low findings, `approve_with_comments` medium or lower, and `request_changes` needs at least one.
- 8f268aa: Add an independent code reviewer agent. It reviews one Git commit against its parent without the author's explanation, records its own findings first, and only then asks the host about intent through Spindle's interactive MCP questions. It returns a structured review that keeps independently found issues separate from concerns resolved by the host's answers. Git runs read-only in a private, isolated Git directory, so the reviewed repository's hooks, filters and configured programs never run.
- 6ad87bd: Review a branch against a base. `{"base":"origin/main"}` reviews the commits since the merge base of that revision and `HEAD`, plus all uncommitted work, from one private snapshot taken even when the tree is clean. The base, merge base and `HEAD` are fixed when the review starts, so moving a branch or committing during the interview doesn't change what is reviewed. The result reports the target as `{"kind":"branch","base":"origin/main"}` and the merge base commit in `reviewed.base`. A base that names no commit or shares no history with `HEAD` is refused, as is a repository with no commit yet, and a shallow clone that lacks the history asks you to fetch more. Pass at most one of `changes`, `commit` and `base`.
- 52f46f2: Review uncommitted and staged changes. With no input, the reviewer now reviews everything `git add -A` would record, or `HEAD` when there is nothing uncommitted. `{"changes":"staged"}` reviews only the staged changes. The work is snapshot once into a private Git directory, so edits made while answering questions don't change the review, and the result lists the files changed since the snapshot. The snapshot runs no hook, filter or fsmonitor program and writes nothing to the repository. Files a filter driver such as Git LFS rewrites are listed as not reviewed, and a checkout with a sparse index is refused, as is work your Git would refuse to stage under `core.safecrlf`.

### Patch Changes

- 16820ba: Bound the reviewer's Git commands. Each tool call gives Git 120 seconds in total. A command that runs past that limit or prints more than 64 MiB is stopped, and the tool returns an error that names the command and suggests what to do. Outside Windows, every process the command started is stopped too. A snapshot blocked by a FIFO in the work tree no longer hangs the review. A cancelled review starts no further Git command.
- Updated dependencies [36c19ec]
- Updated dependencies [ff11e4e]
  - spindle-runtime@0.3.0
