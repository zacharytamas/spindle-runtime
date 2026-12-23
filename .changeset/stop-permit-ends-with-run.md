---
"spindle-runtime": patch
---

Keep a stopped thread's queued work held when its run ends while Ctrl-C is still being recorded. In that case the stopping process could still start a child on the held tree.
