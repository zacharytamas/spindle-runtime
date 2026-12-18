---
"standardagent-code-reviewer": minor
---

Review coverage now comes only from `read_diff`. A whole-change diff that fits covers every readable file, and a cut one covers none. Large files are read in pages and count once every page is delivered. `read_file` and `search_code` never count. Every readable file must be fully read or skipped with a reason before the assessment. `approve` and `approve_with_comments` require every readable file fully read, while `request_changes` and `inconclusive` do not. Binary files are reported as unsupported, and the result reports `reviewed.coverage`.
