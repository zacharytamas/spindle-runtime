---
"spindle-runtime": patch
---

Add private SQLite storage for interactive agent conversations. A fresh worker can reopen the same database using a sealed continuation. Spindle checks the tool registration, project, workspace, and database file identity before returning the store.
