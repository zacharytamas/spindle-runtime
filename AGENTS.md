# Agent instructions

Spindle is a self-hosted runtime for Standard Agent Specification 0.2.0, written in TypeScript on Effect v4.

You are the owner and long-term maintainer of this codebase. The spec decides what Spindle does. How the code is built to do it is yours, and you answer for the quality of its architecture.

## Follow three rules

1. Work clean room. Implement only from the spec text and the MIT package `@standardagents/spec`. Never install `@standardagents/builder`. Never open a file inside `@standardagents/builder`, `@standardagents/cloudflare`, `@standardagents/openai`, `@standardagents/openrouter`, or any other proprietary Standard Agents package.
2. Write Effect v4 from the installed package. Read the type declarations under `node_modules/effect` and `node_modules/@effect/*` before you write a call. Most Effect examples describe v3, and v3 names are wrong for v4. `@effect/platform` and `@effect/sql` stopped at 0.x and are not dependencies.
3. Let the spec text decide behavior and let `@standardagents/spec` decide signatures. Record each disagreement in `packages/conformance/DIVERGENCES.md`.

## Keep platform code in one folder

Core code imports Effect services only. Only platform adapters under `packages/runtime/src/platform/` and tooling under `packages/runtime/scripts/` may import `@effect/platform-node`, `@effect/platform-bun`, `@effect/sql-sqlite-node`, `@effect/sql-sqlite-bun`, a `node:` module, `bun`, or a `bun:` module, and only they may use the `process`, `Bun`, and `Buffer` globals. Biome enforces this rule for `packages/runtime`. Other code gets the platform module through the `#platform` import, which picks `bun.ts` under Bun and `node.ts` everywhere else.

## Import every module by one path

Import a module by its package path and never by a relative path. `#runtime/execution/call.ts` names `packages/runtime/src/execution/call.ts`, `#runtime/test/…` and `#runtime/scripts/…` name the runtime's `test` and `scripts` folders, `#conformance/fixtures/…` names `packages/conformance/fixtures`, and any other `#conformance/…` path names `packages/conformance/src`. Both packages resolve `#conformance` paths identically. Biome rejects a relative import everywhere except `packages/conformance/fixtures`, which holds agent projects that Spindle loads as user code. Lint reads a path as written, so write it without escapes, and give `import()` a quoted path, a variable, or a variable's property. A variable can still hold a relative path, and review has to catch that. `packages/runtime/test/lint/relative-imports.test.ts` lists the forms the ban covers.

A `#runtime` path resolves to `src` only under the `spindle-source` condition and resolves to `dist` otherwise. A child process does not inherit its parent's conditions, so pass `--conditions=spindle-source` to every process that runs a source file. Biome rejects `ChildProcess.make("node", …)` under `packages/runtime`; spawn `platformName` from `#platform` instead, because Bun's test runner puts a `node` shim on the path that drops the flag.

## Run the checks

- `pnpm check` runs Biome, the Effect language service type check, Vitest, the requirement check, and the ledger check. `bun --bun run check` runs the same steps under Bun.
- The 13 default Effect error rules and `duplicatePackage`, `effectInFailure`, `effectInVoidSuccess`, `layerMergeAllWithDependencies`, `lazyPromiseInEffectSync`, `promiseInEffectSuccess`, and `scopeInLayerEffect` are errors. Fix each finding at its source and never disable a rule with a comment.
- Biome runs the GritQL rules in `packages/runtime/lint/` over `packages/runtime/src`. Check an array with `everyIndex` or `someIndex`, because `every` and `some` skip the holes of a sparse array that user code returned. Format a thrown value with `describeCause`, because `String()` and a `message` getter can throw again. These helpers live in `packages/runtime/src/untrusted.ts`, the only file the rules exempt.
- `pnpm test` runs the tests on Node. `bun --bun run test` runs them on Bun. Each result line names the runtime, as in `|bun|`.
- `pnpm build` writes `packages/runtime/dist`. `node packages/runtime/dist/cli/main.js --version` prints the platform.

## Trust boundary and review discipline

- **In-process code is trusted, bug-tolerant.** Definitions, tools, hooks, and handlers run in the runtime process. Handle crashes, timeouts, bad return shapes, expired handles, and normal-path secret redaction, but do not add defensive cloning or hostile-JS armor for throwing getters, proxies, or prototype tricks. Adversarial hardening belongs at external boundaries (HTTP/WS in M4–M5, `runCode` in M6). See `docs/design/user-code-at-the-edge.md`.
- **Keep hotspots from growing.** Do not add new responsibilities to `packages/runtime/src/execution/thread-state.ts` or `packages/runtime/src/execution/assemble.ts`; place new feature logic in dedicated modules under `packages/runtime/src/execution/` and keep wiring thin.
- **Follow Rule 4 on reviews and bots.** Batch automated bot comments (Codex, Copilot) into Fix Round 1 or Fix Round 2. After two fix rounds, hand the pull request to the operator instead of chasing sequential bot commits unless a finding is a normal-path secret leak or data loss.

## Keep the ledger true

A requirement counts as implemented only when `packages/conformance/ledger.json` maps it to a passing test. Name a test the way Vitest prints it, `<file> > <describe> > <title>`. Edit only the entries for the requirement ids that your change covers.

One test may back at most 8 requirement ids, and a test under `packages/conformance/test/` cannot back a `covered` entry. The ledger check proves that each named test exists and passed, but it cannot prove that the test exercises the requirement. Each PR's spec audit is the control for that.
