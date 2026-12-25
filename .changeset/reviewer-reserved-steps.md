---
"standardagent-code-reviewer": patch
---

Deliver a review that runs long instead of losing it. The reviewer keeps its last eight steps for recording and delivering, and a review that still uses every step now ends `incomplete` with its recorded findings. It used to fail with `no_result`.
