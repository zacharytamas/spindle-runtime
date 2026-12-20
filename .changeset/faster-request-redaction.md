---
"spindle-runtime": patch
---

Speed up model requests on long conversations by reusing secret redaction rules and skipping request copies when no observer is listening. Keep fallback messages isolated from edits made by earlier providers.
