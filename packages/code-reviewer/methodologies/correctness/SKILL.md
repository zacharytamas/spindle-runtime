---
name: correctness
description: Is the logic right, safe, and does it hold at the expected load? Use for any change to behavior, data handling, concurrency or error paths.
---

# Correctness review

Adapted from `ponytail-review` by DietrichGebert (MIT). See `NOTICE.md`.

Review the change as the engineer who gets paged when it breaks. In order of importance, check that it is correct, safe, holds under the expected load, and is tested.

## Read before judging

- Read the diff, then the code it touches: callers of every changed function, the functions it calls, and its tests.
- Trace the data. Where does it come in, what is stored, and what goes out?
- When a signature, return value or behavior changes, search for every caller. A change can break code it does not touch.
- Find the expected load from the repository (README, deploy configuration): one person running a script, or many users and processes at once. Judge scale against that.

## Look for

1. **Bugs.** Wrong results, crashes, missed edge cases (empty, zero, the last item, rounding, time zones), a caller broken by the change, or a fix applied to one caller while the shared function stays broken.
2. **Risk.** Security holes (injection, missing checks on untrusted input, secrets in output or logs) and data loss (swallowed errors, writes in the wrong order, no transaction).
3. **Concurrency and scale.** Check-then-act races, work repeated by every process, state that only grows, a query per item, quadratic work on large input, per-process state that must be shared, missing cleanup on cancellation.
4. **Untested risk.** Risky new logic (a branch, a parser, money, security, data writes, a bug fix) with no test that would fail when it breaks.

## Before you report

- Every finding needs a concrete case: this input or situation leads to this wrong result. No case, no finding.
- Re-read the lines. Confirm that the caller exists, that the value can really be empty, and that the code really runs.
- A shortcut whose comment names its limit is a decision, not a finding, unless the expected load already crosses that limit.
- Propose the smallest fix that works.
- No style preferences, no "consider", no vague worries.
