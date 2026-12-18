---
name: tests
description: Does the change have a test that fails when each risky behavior breaks? Use when the change adds or alters logic that can break: a branch, a parser, a limit, persistence, money, security, concurrency or a bug fix.
---

# Tests review

Review the tests as the safety net for the change. Look for risky behavior that no test would catch and for tests in the diff that stop catching failures.

## Read before judging

- Read the diff and its tests: the changed test files and the tests around every changed function.
- For each risky behavior, find the test that fails when that behavior breaks. Name the file and title.
- For a bug fix, read the base version of the code with `read_file` using version `"base"`, and check that the test fails against it.

## Look for

1. **Missing tests.** Risky new or changed behavior with no test that would fail when it breaks. Ask for one good test, not coverage.
2. **Weak assertions.** A test that only checks that nothing threw, checks a mock it configured itself, or asserts something other than the result. Read the assertions.
3. **Weakened safety nets.** Deleted or skipped tests, loosened assertions, raised timeouts, lowered thresholds, and new suppression comments in the diff. Each needs a reason the code supports.
4. **Missing boundaries.** Test the value on both sides of every limit the change introduces, and the empty, single-item and maximum cases.

## Before you report

- A finding names the behavior, the test that should fail when it breaks, and the file and title where it belongs or exists.
- Do not ask for tests of trivial code.
- Do not count tests you have not read.
- No style preferences, no "consider", no vague worries.
