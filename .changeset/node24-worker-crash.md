---
"spindle-runtime": patch
---

Work around a Node 24 bug that could end the Spindle process with `SIGSEGV` or `SIGTRAP` while it generated types or ran sandboxed code. Spindle now turns off V8's WebAssembly code cleanup on Node 24. Other Node versions and Bun are unchanged.
