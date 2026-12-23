---
"spindle-runtime": patch
"standardagent-code-reviewer": patch
---

Stop a running Git command when Spindle stops the review, for example at `spindle mcp --timeout`. Before, Git could keep running on its own. Tools can read `SPINDLE_WORKER_GROUP` to learn that Spindle ends their process group with the call.
