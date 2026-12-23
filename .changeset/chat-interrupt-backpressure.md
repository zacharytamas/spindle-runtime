---
"spindle-runtime": patch
---

Let Ctrl-C stop or abort a `spindle chat` run while a pager or pipe is slow to read its output. If the output is still stuck, one more Ctrl-C ends the chat. SIGTERM also ends any command whose output is stuck. When a signal ends a command, Spindle waits at most 500 ms for a stuck reader and then drops the output that it has not read.
