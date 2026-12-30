---
"spindle-runtime": patch
---

`state.writeFile` now refuses a transferred `ArrayBuffer`, or a view of one, with `InvalidArguments` instead of an untyped `TypeError`.
