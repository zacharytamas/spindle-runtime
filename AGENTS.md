# Agent instructions

Spindle is a self-hosted runtime for Standard Agent Specification 0.2.0, written in TypeScript on Effect v4.

You are the owner and long-term maintainer of this codebase. The spec decides what Spindle does. How the code is built to do it is yours, and you answer for the quality of its architecture.

## Follow three rules

1. Work clean room. Implement only from the spec text and the MIT package `@standardagents/spec`. Never install `@standardagents/builder`. Never open a file inside `@standardagents/builder`, `@standardagents/cloudflare`, `@standardagents/openai`, `@standardagents/openrouter`, or any other proprietary Standard Agents package.
2. Write Effect v4 from the installed package. Read the type declarations under `node_modules/effect` and `node_modules/@effect/*` before you write a call. Most Effect examples describe v3, and v3 names are wrong for v4. `@effect/platform` and `@effect/sql` stopped at 0.x and are not dependencies.
3. Let the spec text decide behavior and let `@standardagents/spec` decide signatures. Record each disagreement in `packages/conformance/DIVERGENCES.md`.

## Keep platform code in one folder

Core code imports Effect services only. Only platform adapters under `packages/runtime/src/platform/` and tooling under `packages/runtime/scripts/` may import `@effect/platform-node`, `@effect/platform-bun`, `@effect/sql-sqlite-node`, `@effect/sql-sqlite-bun`, a `node:` module, `bun`, or a `bun:` module, and only they may use the `process`, `Bun`, and `Buffer` globals. oxlint enforces this rule for `packages/runtime`. Other code gets the platform module through the `#platform` import, which picks `bun.ts` under Bun and `node.ts` everywhere else.

## Import every module by one path

Import modules by package path. Only standalone agent projects under `packages/conformance/fixtures/` and `packages/web/src/examples/` may use relative imports within the same project. Spindle loads these projects as user code, and tutorial readers copy them outside the repository. `#runtime/execution/call.ts` names `packages/runtime/src/execution/call.ts`, `#runtime/test/…` and `#runtime/scripts/…` name the runtime's `test` and `scripts` folders, `#conformance/fixtures/…` names `packages/conformance/fixtures`, and any other `#conformance/…` path names `packages/conformance/src`. Both packages resolve `#conformance` paths identically. oxlint rejects relative imports outside those two folders. Give `import()` a quoted path, a variable, or a variable's property. A variable can still hold a relative path, and review has to catch that. `packages/runtime/test/lint/relative-imports.test.ts` lists the forms the ban covers.

A `#runtime` path resolves to `src` only under the `spindle-source` condition and resolves to `dist` otherwise. A child process does not inherit its parent's conditions, so pass `--conditions=spindle-source` to every process that runs a source file. oxlint rejects `ChildProcess.make("node", …)` under `packages/runtime`; spawn `platformName` from `#platform` instead, because Bun's test runner puts a `node` shim on the path that drops the flag.

## Run the checks

- `pnpm check` runs the ignored-file check, oxfmt, oxlint, the Effect language service type check, Vitest, the requirement check, the ledger check, and `pnpm fallow`. `bun --bun run check` runs the same steps under Bun.
- Effect language service rules configured in `tsconfig.json` are enforced as errors. Fix each finding at its source; `packages/runtime/test/lint/effect-diagnostics.test.ts` rejects `@effect-diagnostics` suppression comments.
- oxlint runs the Spindle rules in `packages/runtime/lint/spindle.mjs`, and `oxlint.config.ts` scopes each rule to its folders. Check an array with `everyIndex` or `someIndex`, because `every` and `some` skip the holes of a sparse array that user code returned. Format a thrown value with `describeCause`, because `String()` and a `message` getter can throw again. These helpers live in `packages/runtime/src/untrusted.ts`, the only file the rules exempt.
- `pnpm exec vitest run <path>` runs one test file or folder on Node, as in `pnpm exec vitest run packages/runtime/test/lint/relative-imports.test.ts`. Add `-t "<title>"` to run one test.
- `pnpm test` runs the tests on Node. `bun --bun run test` runs them on Bun. Each result line names the project, as in `|bun|` (isolated) or `|bun-shared|` (shared worker).
- `pnpm build` writes `packages/runtime/dist`. `node packages/runtime/dist/cli/main.js --version` prints the platform.
- Scoped guidance lives in `packages/code-reviewer/AGENTS.md`, `packages/runtime/src/cli/AGENTS.md`, `packages/runtime/src/platform/AGENTS.md`, and `packages/runtime/test/AGENTS.md`.

## Making changes

- **In-process code is trusted, bug-tolerant.** Definitions, tools, hooks, and handlers run in the runtime process. Handle crashes, timeouts, bad return shapes, expired handles, and normal-path secret redaction, but do not add defensive cloning or hostile-JS armor for throwing getters, proxies, or prototype tricks. Adversarial hardening belongs at external boundaries (HTTP, WebSockets, and `runCode`). See `docs/design/user-code-at-the-edge.md`.
- **Keep hotspots from growing.** Do not add new responsibilities to `packages/runtime/src/execution/thread-state.ts` or `packages/runtime/src/execution/assemble.ts`; place new feature logic in dedicated modules under `packages/runtime/src/execution/` and keep wiring thin.
- **Follow nearby examples.** Read a similar implementation and its tests first. Keep the change local. Explain a new pattern when the existing one cannot express the behavior.
- **Check the change.** Run focused tests with `pnpm exec vitest run <path>` while working and read the final diff. Use the full Node and Bun checks for changes that span the runtime. For documentation alone, verify the claims and links you changed.
- **Match review depth to risk.** Self-review is usually enough. Seek an independent review when a change puts data, isolation, or correctness at risk and a specific question remains. Batch useful feedback and recheck what changed.
- **Check relevant failure modes.** For concurrent work, check resource cleanup, cancellation, and ordering across waits. For data boundaries, check encoding, configured limits, and error propagation through alternate paths. Keep per-step work independent of thread length where the operation permits it.
- **Resolve material findings.** Fix incorrect behavior, data loss, secret exposure, broken durability or isolation, and unsupported conformance claims before merging. Record actionable deferred work in [open work](docs/follow-ups.md) with the scenario and what would settle it. Keep raw review logs local.
- **Diagnose failures before retrying.** When a full-suite or benchmark run exits non-zero, keep the JSON report and record the exact failing test name and stack trace before rerunning or calling it a flake. Do not treat a clean retry as proof that a failure is unrelated.

## Keep in step with GitHub

- **Look for open work first.** Before you plan or build something, run `gh pr list`. If an open PR covers it, lead with that instead of a second version.
- **Update the branch before you push.** Other sessions land work while you do yours. Run `git fetch origin`, rebase onto `origin/main`, and rerun the checks that the new commits could affect.
- **Add a changeset when users would notice the change.** [CONTRIBUTING.md](CONTRIBUTING.md#describe-a-release) says which changes need one. Commit it with the change.
- **Open dependent PRs with `gh stack`.** Use `gh stack init <bottom> <top>` and `gh stack submit --auto --open`, or `gh stack link <bottom> <top>` for PRs that exist. A PR whose base is another branch is not a stack until you do.
- **Read review threads before you call a PR green or ready.** Green means that the checks pass and no review thread is unresolved. `gh pr view` and `gh pr checks` do not show threads, and a passing Bugbot check can still have findings. Ask for them:

  ```sh
  gh api graphql -F number=<PR> -f query='query($number: Int!) { repository(owner: "zacharytamas", name: "spindle-runtime") { pullRequest(number: $number) { reviewThreads(first: 100) { nodes { isResolved path line comments(first: 1) { nodes { author { login } body } } } } } } }'
  ```

## Write replies for someone who has been away

The owner reads your reply without opening the files you read, and does not remember the names that sessions and design notes give things.

- Say what a thing does in plain words the first time it comes up. Item codes, rule numbers and terms from the design notes can follow in parentheses, but never stand in for the description.
- For each decision you ask for, say what happens today, what each choice would change for someone who uses Spindle, and which one you recommend.

## Keep the ledger true

A requirement counts as implemented only when `packages/conformance/ledger.json` maps it to a passing test. Name a test the way Vitest prints it, `<file> > <describe> > <title>`. Edit only the entries for the requirement ids that your change covers.

One test may back at most 8 requirement ids, and a test under `packages/conformance/test/` cannot back a `covered` entry. The ledger check proves that each named test exists and passed, but it cannot prove that the test exercises the requirement. Each PR's spec audit is the control for that.

## Follow the code style

`pnpm exec ultracite fix` formats the code and fixes most style problems. oxlint reports the rest, so this list covers only what neither one catches:

- Await or return every promise. oxlint's rule for unhandled promises needs type-aware linting, which is off here, so a forgotten `await` passes `pnpm check`.
- Narrow a type with a check instead of asserting it with `as`.
- Use `??` for a default when `""`, `0` or `false` is a valid value, because `||` replaces those too.
- Keep a regex literal at the top of the module instead of inside a loop, unless it has the `g` or `y` flag. A shared one keeps its position between calls.
- Name a constant for a number whose meaning is not obvious, with its unit, as in `GIT_BUDGET_MS`.
- Comment on why the code does something, not on what it does.
