---
"standardagent-code-reviewer": minor
---

The reviewer now treats material duplication of a shared rule, policy scattered across unrelated layers, unnecessary indirection, and state that must be kept in step in several places as blockers when a concrete simpler alternative exists, even at low or medium severity. Before blocking on one, it asks the host one neutral question: what, if anything, would change with that alternative. A specific binding constraint justifies the design; preference or speculative future use does not. It skips the question when the repository already settles it, the finding is a demonstrated defect, or interviews are disabled.
