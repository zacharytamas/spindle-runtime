---
"spindle-runtime": patch
---

Keep `req.signal` working on Node while an endpoint streams its response. The signal could stop firing after garbage collection, so a handler's abort listener sometimes never ran at the deadline or when the client left.
