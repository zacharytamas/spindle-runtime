---
"spindle-runtime": patch
---

Run each interactive start or answer in a separate worker. The host validates the reply and waits for the worker to exit before returning, so no worker stays open between questions.
