---
"spindle-runtime": patch
---

Encrypt pending bootstrap inputs and validated arguments before writing them to SQLite. Check the proposed child tree in memory so rejected creates and request lookups leave no provisional child data in the write-ahead log.

Stop older writers before upgrading. The first open uses the existing key to migrate pending requests, rebuilds the database with `VACUUM`, and truncates the write-ahead log. Allow time and disk space for this step. To roll back, restore a protected pre-upgrade backup with the older runtime.
