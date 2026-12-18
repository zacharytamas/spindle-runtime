---
"standardagent-code-reviewer": minor
---

Withhold credential-like files from every read surface. The reviewer lists their names and reasons, but never shows their contents in inspection, diffs, file reads or searches, and leaves uncommitted working copies out of the private snapshot. The result reports them in `reviewed.withheld`.
