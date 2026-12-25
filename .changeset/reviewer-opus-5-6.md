---
"standardagent-code-reviewer": minor
---

Run the reviewer on Claude Opus 5.6. Its model ID is now `claude-opus-5-6`, so add a `[[routes]]` entry for that ID to your Spindle configuration before you upgrade, with the same `provider` and `via` as your `claude-opus-5-5` route. Opus 5.6 requires 30-day data retention. If your organization has zero data retention, check that your provider allows the model, or stay on the previous version.
