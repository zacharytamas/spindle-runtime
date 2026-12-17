---
"spindle-runtime": patch
---

Store each interactive question round in the conversation's SQLite database. Only one worker can accept a batch of answers. Spindle saves the response and any next question in one transaction so a restart cannot leave them out of sync.
