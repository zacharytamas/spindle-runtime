---
"spindle-runtime": patch
---

Let internal callers retry the same answers to recover a saved response, including its original continuation. Spindle reports when work is still in progress, the outcome is unknown, or the answers conflict. A retry never sends accepted answers to the agent again.
