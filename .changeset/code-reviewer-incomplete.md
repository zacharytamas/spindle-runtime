---
"standardagent-code-reviewer": minor
---

A review that cannot finish now ends with an `incomplete` result instead of losing its work. The result gives a `reason`, keeps the recorded assessment as `preliminary` with no verdict, lists the `interview`, and includes `reviewed` once the target was fixed. Long text and lists are shortened to keep the result under 512 KiB and marked `truncated`. The reviewer ends this way by calling `stop_review`, or when `ask_host` has no staged questions. A reviewer that is merely undecided still finishes with `inconclusive`. The private snapshot is now removed after any delivered complete or incomplete result, and kept while the reviewer can still retry a refused call.
