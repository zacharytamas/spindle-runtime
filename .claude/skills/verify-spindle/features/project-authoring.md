# Project authoring

A user scaffolds a new agent project with `spindle init`, checks that every definition loads with `spindle validate`, and generates or checks the TypeScript type registry with `spindle types`.

## Sub-features

- `init-scaffold` writes a runnable project with a sample script.
- `validate-list` lists every loaded definition and reports errors and warnings.
- `validate-routes` shows each model's provider connection without calling it.
- `validate-errors` reports load failures and exits nonzero.
- `types-write` writes `.agents/types.d.ts` (or `--out`).
- `types-check` passes on current output and fails on missing output.

## How to get to it (user POV)

- `spindle init <dir>`, then `npm install` and the printed next steps.
- `spindle validate [dir] [--list] [--routes] [--json]`.
- `spindle types [dir] [--out <file>] [--check]`.

## Driving it with the CLI

Preconditions:

- Baseline from the index with `env.sh` loaded. No server is needed.
- The scaffold depends on `@standardagents/spec`, `spindle-runtime`, and `zod`. To test this checkout instead of npm's published packages, link them from the workspace rather than running `npm install`:

  ```sh
  cd "$RUN/state" && node "$cli" init demo
  mkdir -p demo/node_modules/@standardagents
  ln -s "$repo/packages/runtime/node_modules/@standardagents/spec" demo/node_modules/@standardagents/spec
  ln -s "$repo/packages/runtime/node_modules/zod" demo/node_modules/zod
  ln -s "$repo/packages/runtime" demo/node_modules/spindle-runtime
  ```

- **Init.** `node "$cli" init demo` exits `0`, prints `Initialized Spindle project in …/demo`, lists `package.json`, `tsconfig.json`, `agents/models/default.ts`, `agents/tools/save_note.ts`, `agents/prompts/demo.ts`, `agents/agents/demo.ts`, `scripts/sample.json`, and prints next steps.
- **Validate before deps.** Without the links, `node "$cli" validate demo --list` reports `definition_load_failed … Cannot find package '@standardagents/spec'` and `4 errors`. Check the exit code without a pipe: it must be nonzero.
- **Validate.** With the links, `node "$cli" validate demo --list` exits `0` and lists `agent demo`, `prompt demo`, `tool save_note`, `model default`, then `0 errors, 0 warnings`.
- **Run the scaffold.** `cd demo && node "$cli" run demo --script scripts/sample.json -m "Save status as ready"` exits `0`; stdout shows `[tool call] save_note {"key":"status","value":"ready"}` and `Saved status as ready.`.
- **Types.** In `demo`, `node "$cli" types .` prints `wrote …/demo/.agents/types.d.ts`; `node "$cli" types . --check` exits `0` and prints `… is current`.
- **Routes.** `node "$cli" validate "$fixture" --routes` prints a `KIND DEFINITION PROVIDER MODEL …` table with a `direct  lane  spindle_test  scripted` row (the model id comes from `SPINDLE_TEST_MODEL`, which `env.sh` sets to `scripted`).
- **Types check failure.** `node "$cli" types "$fixture" --check` exits `1` because the fixture has no `.agents/types.d.ts` and no `tsconfig.json`.
- **Proof.** Save each command's stdout, stderr, and exit code under `$EVIDENCE`. Remove `demo` with `down.sh` (it lives in `state/`).

## Gotchas

- `npm install` in the scaffold installs the *published* `spindle-runtime`, not this checkout, and needs the network. Use the links above to verify local changes.
- `echo $?` after `node "$cli" validate … | tail` reports `tail`'s status. Capture the exit code without a pipe.
- `init` prints a live-run hint for `OPENROUTER_API_KEY`. Offline verification uses `--script` only.
- `validate --package` runs `npm pack` and an install, which may touch the network. It has no recipe here yet.
