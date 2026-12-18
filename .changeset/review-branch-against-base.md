---
"standardagent-code-reviewer": minor
---

Review a branch against a base. `{"base":"origin/main"}` reviews the commits since the merge base of that revision and `HEAD`, plus all uncommitted work, from one private snapshot taken even when the tree is clean. The base, merge base and `HEAD` are fixed when the review starts, so moving a branch or committing during the interview doesn't change what is reviewed. The result reports the target as `{"kind":"branch","base":"origin/main"}` and the merge base commit in `reviewed.base`. A base that names no commit or shares no history with `HEAD` is refused, as is a repository with no commit yet, and a shallow clone that lacks the history asks you to fetch more. Pass at most one of `changes`, `commit` and `base`.
