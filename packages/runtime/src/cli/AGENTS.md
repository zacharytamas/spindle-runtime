# CLI instructions

These rules apply to modules under `packages/runtime/src/cli/`.

## Keep command entries lazy

Command entry modules (`main.ts`, `flags.ts`, `add.ts`, `chat.ts`, `init.ts`, `invoke.ts`, `key.ts`, `mcp.ts`, `run.ts`, `send.ts`, `serve.ts`, `skill.ts`, `status.ts`, `tools.ts`, `types.ts`, `validate.ts`, and any new `<cmd>.ts`) must stay free of heavy static imports so `--version`, `--help`, and flag parse errors stay fast.

Put each command implementation in a sibling `*-handler.ts` file and load it inside the command action with `Effect.promise(() => import("#runtime/cli/<name>-handler.ts"))`.

`spindle/no-heavy-cli-import` enforces this on every file in `packages/runtime/src/cli/` except `*-handler.ts` and the listed shared helpers (`shared.ts`, `database.ts`, `human-answer.ts`, `route-report.ts`, `tool-input.ts`, `validate-package.ts`). `packages/runtime/test/lint/cli-startup.test.ts` walks the full static import closure of `main.ts` across Node and Bun to catch indirect regressions.

## Share CLI and server defaults

Keep numeric defaults shared between CLI flags and the HTTP server (`MAX_BODY`, `MAX_STREAMS`, `ENDPOINT_TIMEOUT_MS`, `ENV_REQUEST_TTL_MS`) in `packages/runtime/src/server/defaults.ts` instead of duplicating literals.
