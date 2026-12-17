# Project authoring

A user scaffolds a new agent project with `spindle init`, checks that every definition loads with `spindle validate`, and generates or checks the TypeScript type registry with `spindle types`.

## Sub-features

- `init-scaffold` writes a runnable project with a sample script.
- `validate-errors` reports load failures and exits nonzero.
- `validate-list` lists every loaded definition and reports errors and warnings.
- `validate-routes` shows each model's provider connection without calling it.
- `types-write` writes `.agents/types.d.ts`.
- `types-check` passes on current output and fails on missing output.

## How to get to it (user POV)

- `spindle init <dir>`, then `npm install` and the printed next steps.
- `spindle validate [dir] [--list] [--routes] [--json]`.
- `spindle types [dir] [--out <file>] [--check]`.

## Driving it with run.sh

Preconditions:

- `$S/up.sh $id cli` printed `ready mode=cli …`.
- `demo=$R/state/demo`, which does not exist yet.

- **Init.** Run `$S/run.sh $id init-scaffold spindle init $demo`. `exit 0`. stdout starts `Initialized Spindle project in …/demo`, lists `package.json`, `tsconfig.json`, `agents/models/default.ts`, `agents/tools/save_note.ts`, `agents/prompts/demo.ts`, `agents/agents/demo.ts`, `scripts/sample.json`, and prints next steps.
- **Validate before dependencies.** Run `$S/run.sh $id validate-errors spindle validate $demo --list`. `exit 1`. Output reports `definition_load_failed … Cannot find package '@standardagents/spec'` and `4 errors`.
- **Link this checkout's packages.** `npm install` would fetch the published packages instead. Run:

  ```sh
  mkdir -p $demo/node_modules/@standardagents
  ln -s "$PWD/packages/runtime/node_modules/@standardagents/spec" $demo/node_modules/@standardagents/spec
  ln -s "$PWD/packages/runtime/node_modules/zod" $demo/node_modules/zod
  ln -s "$PWD/packages/runtime" $demo/node_modules/spindle-runtime
  ```

- **Validate.** Run `$S/run.sh $id validate-list spindle validate $demo --list`. `exit 0`. Lists `agent demo`, `prompt demo`, `tool save_note`, `model default`, then `0 errors, 0 warnings`.
- **Run the scaffold.** Run `$S/run.sh $id init-run spindle run demo --dir $demo --script $demo/scripts/sample.json -m "Save status as ready"`. `exit 0`; stdout shows `[tool call] save_note {"key":"status","value":"ready"}` and `Saved status as ready.`.
- **Types.** Run `$S/run.sh $id types-write spindle types $demo`. stdout `wrote …/demo/.agents/types.d.ts`. Then `$S/run.sh $id types-check spindle types $demo --check`: `exit 0`, stdout `… is current`.
- **Types check failure.** Run `$S/run.sh $id types-check-missing spindle types $F --check`. `exit 1`: the fixture has no `.agents/types.d.ts` and no `tsconfig.json`.
- **Routes.** Run `$S/run.sh $id validate-routes spindle validate $F --routes`. `exit 0`. stdout has a `KIND DEFINITION PROVIDER MODEL …` header and a row starting `direct  lane  spindle_test  claude-haiku-5-5`: the fixture's default model, because a `cli` run has no scripted endpoint.

## Gotchas

- `npm install` in the scaffold installs the published `spindle-runtime`, not this checkout, and needs the network. Use the links above to verify local changes.
- `init` refuses to write into an existing project; use a fresh path per attempt.
- `init` prints a live-run hint for `OPENROUTER_API_KEY`. Offline verification uses `--script` only; runs strip that key.
- `validate --package` runs `npm pack` and an install, which may touch the network. It has no recipe here yet.
