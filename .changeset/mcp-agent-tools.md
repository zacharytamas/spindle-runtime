---
"spindle-runtime": minor
---

Run `spindle mcp --workspace /path/to/repo` to expose registered agents as individual MCP tools over stdio. Codex and Claude Code can discover each tool's input schema and call it with a message or a structured object. The server reads workspace settings on each call.
