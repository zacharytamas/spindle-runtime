---
"spindle-runtime": patch
---

Add internal validation for interactive agent turns. Spindle distinguishes a request for input from a completed JSON result and matches each answer to its question by ID. Existing MCP tools keep their current behavior.
