---
"standardagent-code-reviewer": patch
---

Bound the reviewer's Git commands. Each tool call gives Git 120 seconds in total. A command that runs past that limit or prints more than 64 MiB is stopped, and the tool returns an error that names the command and suggests what to do. Outside Windows, every process the command started is stopped too. A snapshot blocked by a FIFO in the work tree no longer hangs the review. A cancelled review starts no further Git command.
