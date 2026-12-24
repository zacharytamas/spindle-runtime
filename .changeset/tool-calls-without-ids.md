---
"spindle-runtime": patch
---

Run every tool call from an OpenAI-compatible endpoint that omits tool call IDs when the model does not stream. All but the last call in a response used to be lost.
