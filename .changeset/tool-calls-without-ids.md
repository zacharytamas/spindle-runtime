---
"spindle-runtime": patch
---

Run every tool call from an OpenAI-compatible endpoint that omits tool call IDs or sends empty ones. Calls that ended up with the same ID used to be lost.
