---
"spindle-runtime": patch
---

Stop an open file stream when its file moves, even if the file, or another copy of its bytes, is back at the same path by the next read. This covers `state.readFileStream` and the file download route. The first open of a database adds one column to its `files` table.
