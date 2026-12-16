---
"spindle-runtime": minor
---

Register and list agent tools with `input = "structured"` in the operator file. The runtime validates structured tool arguments together with any workspace settings and sends only the caller’s JSON as the human message. Inspect the public schema with `spindle tools describe <alias> --json` and pass an object with `spindle invoke <alias> --input` inline or from stdin with `--input -`. Message tools still accept `-m`.
