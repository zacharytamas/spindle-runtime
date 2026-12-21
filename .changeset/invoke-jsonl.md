---
"spindle-runtime": minor
---

Add `spindle invoke --jsonl`, which prints progress lines while an agent works and then its result. Agents can write their own lines with `state.emit("spindle.progress", text)`. Use `--progress-interval` to space them out. `spindle invoke` now also runs interactive tools and answers their questions with the alias `spindle_answer`.
