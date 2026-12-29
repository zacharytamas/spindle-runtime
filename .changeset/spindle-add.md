---
"spindle-runtime": minor
---

Add `spindle add <package>`, which installs an agent package from npm and registers it. It routes the agent's models through a provider connection, creates the session directory and encryption key that interactive tools need, and prints the settings for Codex and Claude Code. Use `--dry-run` to see the changes first. A package supports it by declaring `spindle.tools` in its `package.json`.
