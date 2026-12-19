---
"standardagent-code-reviewer": minor
---

Install the reviewer from npm with `npm install spindle-runtime standardagent-code-reviewer` in a project directory with an empty `agents/` folder, then register `agent = "standardagent-code-reviewer/code_reviewer"` with that directory as `project`. The package ships compiled JavaScript and its methodologies, so it runs on Node as well as Bun. It needs `spindle-runtime` and `@standardagents/spec` as peers and takes its provider from `spindle-runtime/openai-compatible`.
