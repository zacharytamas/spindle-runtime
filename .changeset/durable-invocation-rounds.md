---
"spindle-runtime": patch
---

Store each interactive question round in the conversation's SQLite database. Only one worker can accept a batch of answers, and only while the root's message history is unchanged. Spindle saves the response and any next question in one transaction so a restart cannot leave them out of sync.
