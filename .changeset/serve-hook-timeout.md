---
"spindle-runtime": patch
---

Apply `spindle serve --hook-timeout` to the hooks that run inside a request, such as the creation hooks of a thread that `POST /threads` makes. They used to keep the default limit of 30 seconds.
