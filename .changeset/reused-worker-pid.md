---
"spindle-runtime": patch
---

Report `outcome_unknown` when the worker that took a set of answers has died and another process now has its PID. A retry used to answer `in_progress` until that process exited. This applies on macOS and Linux, to answers accepted from this version on.
