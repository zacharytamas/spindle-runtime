---
"standardagent-code-reviewer": patch
---

Read several files per step when a change is too large for one result. The reviewer used to fall back to one file per step, so a review of dozens of files could reach its step limit or the call's time limit before it finished. A file whose own diff is too large is still read by itself, in pages.
