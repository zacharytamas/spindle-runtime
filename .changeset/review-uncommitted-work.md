---
"standardagent-code-reviewer": minor
---

Review uncommitted and staged changes. With no input, the reviewer now reviews everything `git add -A` would record, or `HEAD` when there is nothing uncommitted. `{"changes":"staged"}` reviews only the staged changes. The work is snapshot once into a private Git directory, so edits made while answering questions don't change the review, and the result lists the files changed since the snapshot. The snapshot runs no hook, filter or fsmonitor program and writes nothing to the repository. Files a filter driver such as Git LFS rewrites are listed as not reviewed, and a checkout with a sparse index is refused, as is work your Git would refuse to stage under `core.safecrlf`.
