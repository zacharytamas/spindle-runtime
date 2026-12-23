---
"spindle-runtime": patch
---

End an invocation worker when `spindle mcp` or `spindle invoke` is killed, even while a tool blocks the worker. On macOS and Linux, processes that the worker's tools started now end with it unless a tool detached them.
