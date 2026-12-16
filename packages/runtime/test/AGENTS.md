# Test suite instructions

These rules apply to tests under `packages/runtime/test/` and `packages/conformance/test/`.

## Shared workers run without module isolation

Most test files run in the `${runtime}-shared` Vitest project (`vitest.config.ts`), where `isolate` is `false` and multiple files execute sequentially in the same worker.

- Do not keep mutable module-level state in test files or fixtures loaded across multiple test files.
- Use `vi.stubEnv` instead of assigning `process.env` directly. The shared project enables `unstubEnvs` and `restoreMocks`, and `packages/runtime/test/setup.ts` calls `vi.useRealTimers()` in `afterEach`.
- `spindle/no-shared-vi-mock` forbids `vi.mock`, `vi.doMock`, `vi.unmock`, `vi.doUnmock`, and `vi.resetModules` in shared test files. Move any test file that needs module mocking or process isolation into both the isolated `include` and shared `exclude` lists in `vitest.config.ts`, and exempt it in `oxlint.config.ts`. `packages/runtime/test/lint/vitest-isolation.test.ts` checks that those lists match.

## Spend subprocesses carefully

Prefer in-process setup helpers (`seed` in `packages/runtime/test/server/live.ts`, `seedQueue` in `packages/runtime/test/cli/processes.ts`, `addKey` from `#runtime/store/keys.ts`, and `useCodeState()` for QuickJS worker tests). Spawn a real `spindle` subprocess only when testing CLI parsing, signals, exit codes, cross-process SQLite locking, or cross-runtime behavior.

Avoid tight wall-clock upper bounds (such as `<= 50ms`) on subprocesses or worker pools that run alongside parallel workers. Synchronize on events or use generous failure bounds.

## Keep CI workflow checks passing

`packages/runtime/test/lint/workflows.test.ts` validates `.github/workflows/*.yml` for consistent action versions across workflows, `include-hidden-files: true` on dot-prefixed upload paths, `if-no-files-found: error` on blob uploads, and `vitest run` on every CI test or merge invocation.
