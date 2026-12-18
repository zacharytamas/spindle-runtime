---
"spindle-runtime": patch
---

Register a specialist with `completion = "interactive"` to let MCP callers answer questions across calls and server restarts. Start `spindle mcp` with a private `--sessions-dir`, a `--session-ttl` in seconds and a database encryption key. Use `spindle_answer` to continue the conversation or recover a saved reply.
