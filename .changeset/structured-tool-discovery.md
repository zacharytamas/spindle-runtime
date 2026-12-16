---
"spindle-runtime": minor
---

Register and list agent tools with `input = "structured"` in the operator file. The runtime validates structured tool arguments together with any workspace settings and sends only the caller’s JSON as the human message. Keep the default `"message"` mode for the current CLI.
