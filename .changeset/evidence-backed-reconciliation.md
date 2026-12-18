---
"standardagent-code-reviewer": minor
---

The code reviewer now checks every resolution against the evidence and the interview. An answer can no longer withdraw, downgrade or reclassify a defect. A defect whose risk the host or operator accepts stays in the review, with their answer recorded. A resolution resting on a host or operator claim must cite the `answerId` of an answered question about that finding, and blank, `unknown` or `unavailable` answers settle nothing. The verdict must match the findings that stand: `approve` allows only low findings, `approve_with_comments` medium or lower, and `request_changes` needs at least one.
