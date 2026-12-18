---
"standardagent-code-reviewer": minor
---

Add an independent code reviewer agent. It reviews one Git commit against its parent without the author's explanation, records its own findings first, and only then asks the host about intent through Spindle's interactive MCP questions. It returns a structured review that keeps independently found issues separate from concerns resolved by the host's answers. Git runs read-only in a private, isolated Git directory, so the reviewed repository's hooks, filters and configured programs never run.
