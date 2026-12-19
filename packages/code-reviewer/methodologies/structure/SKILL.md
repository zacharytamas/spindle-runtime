---
name: structure
description: Would a simpler arrangement remove branches, flags or helpers the change adds? Use when the change adds modules, abstractions, options or branching to existing flows, or grows a large file.
---

# Structure review

Review the change as the next engineer who has to modify it. Look for arrangement that makes the code harder to change, test or read, and name the cost.

## Read before judging

- Read the diff, the file it lands in and the callers of every function, option or flag it adds.
- Search the repository for an existing helper before accepting a new one. Name the existing path when you find duplication.
- Ask whether a different arrangement would make whole branches, flags or helpers unnecessary.

## Look for

1. **Special cases in unrelated paths.** A branch for one caller or one input inserted into shared code.
2. **Threaded modes.** New boolean flags or options that every caller must pass through.
3. **Misplaced logic.** Logic placed in a layer that does not own the concept.
4. **One-user abstractions.** Wrappers, options and configuration with one user and no stated need. Deleting code is a valid remedy.
5. **Hidden invariants.** Casts, optional fields and silent fallbacks that hide an invariant the type could state.
6. **Large files.** A file the change pushes past roughly a thousand lines when the new code is separable.

## Before you report

- A structural finding proposes the simpler shape concretely, not a vague suggestion to refactor.
- Name the cost: what becomes harder to change, test or read.
- Severity is usually medium or low unless the structure will cause defects. Severity does not decide whether the change can merge: a material structural problem with a concrete simpler alternative blocks even at low or medium severity. Follow the reviewer's structural decision rules.
- Never report taste.
