---
"spindle-runtime": patch
---

Ignore non-decimal numeric `Retry-After` headers such as `0x10` and `1e3`. HTTP dates and decimal seconds, including fractions, still work.
