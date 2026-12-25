---
"spindle-runtime": patch
---

Give `spindle invoke`, `spindle mcp` and `spindle tools describe` 15 minutes by default instead of 5, because an agent such as the code reviewer can need longer than 5 on a large change. An agent that hangs is also stopped later. Pass `--timeout 300` to keep the old limit. Your MCP client can have a shorter limit of its own, such as `tool_timeout_sec` in Codex.
