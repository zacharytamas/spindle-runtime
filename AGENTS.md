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

Import a module by its package path and never by a relative path. `#runtime/execution/call.ts` names `packages/runtime/src/execution/call.ts`, `#runtime/test/…` and `#runtime/scripts/…` name the runtime's `test` and `scripts` folders, `#conformance/fixtures/…` names `packages/conformance/fixtures`, and any other `#conformance/…` path names `packages/conformance/src`. Both packages resolve `#conformance` paths identically. oxlint rejects a relative import everywhere except `packages/conformance/fixtures`, which holds agent projects that Spindle loads as user code. Give `import()` a quoted path, a variable, or a variable's property. A variable can still hold a relative path, and review has to catch that. `packages/runtime/test/lint/relative-imports.test.ts` lists the forms the ban covers.

A `#runtime` path resolves to `src` only under the `spindle-source` condition and resolves to `dist` otherwise. A child process does not inherit its parent's conditions, so pass `--conditions=spindle-source` to every process that runs a source file. oxlint rejects `ChildProcess.make("node", …)` under `packages/runtime`; spawn `platformName` from `#platform` instead, because Bun's test runner puts a `node` shim on the path that drops the flag.

## Run the checks

- `pnpm check` runs the ignored-file check, oxfmt, oxlint, the Effect language service type check, Vitest, the requirement check, the ledger check, and `pnpm fallow`. `bun --bun run check` runs the same steps under Bun.
- Effect language service rules configured in `tsconfig.json` are enforced as errors. Fix each finding at its source; `packages/runtime/test/lint/effect-diagnostics.test.ts` rejects `@effect-diagnostics` suppression comments.
- oxlint runs the Spindle rules in `packages/runtime/lint/spindle.mjs`, and `oxlint.config.ts` scopes each rule to its folders. Check an array with `everyIndex` or `someIndex`, because `every` and `some` skip the holes of a sparse array that user code returned. Format a thrown value with `describeCause`, because `String()` and a `message` getter can throw again. These helpers live in `packages/runtime/src/untrusted.ts`, the only file the rules exempt.
- `pnpm test` runs the tests on Node. `bun --bun run test` runs them on Bun. Each result line names the runtime, as in `|bun|`.
- `pnpm build` writes `packages/runtime/dist`. `node packages/runtime/dist/cli/main.js --version` prints the platform.

## Trust boundary and review discipline

- **In-process code is trusted, bug-tolerant.** Definitions, tools, hooks, and handlers run in the runtime process. Handle crashes, timeouts, bad return shapes, expired handles, and normal-path secret redaction, but do not add defensive cloning or hostile-JS armor for throwing getters, proxies, or prototype tricks. Adversarial hardening belongs at external boundaries (HTTP/WS in M4–M5, `runCode` in M6). See `docs/design/user-code-at-the-edge.md`.
- **Keep hotspots from growing.** Do not add new responsibilities to `packages/runtime/src/execution/thread-state.ts` or `packages/runtime/src/execution/assemble.ts`; place new feature logic in dedicated modules under `packages/runtime/src/execution/` and keep wiring thin.
- **Follow Rule 4 on reviews and bots.** Before opening a pull request, run local Audit 1, complete Fix Round 1, and self-audit every diff written during Fix Round 1 so automated bots review clean code. After a PR is open, batch automated bot comments (Codex, Copilot, Cursor Bugbot) into Fix Round 1 or Fix Round 2, self-auditing every fix commit before push. After two fix rounds, hand the pull request to the operator instead of chasing sequential bot commits unless a finding is a normal-path secret leak or data loss.
- **Check five invariant classes on every build and fix round.** Before declaring an implementation or fix round ready, audit changed code against the five patterns behind late review findings:
  1. *State, counter, timer, and lock conservation*: keep allocations, slots, locks, and timers balanced across errors, timeouts, interruption, and retries (never consume capacity on a dropped operation or cancel a hard-kill timer during a soft settle).
  2. *Await, yield, and dual-channel ordering*: inspect interleavings across `await`, `yield*`, locks, and concurrent signal/callback listeners; never trust pre-yield state after resuming or assume termination-channel arrival order.
  3. *Edge JS/TS encodings and fallback diagnostics*: check `__proto__` own-property preservation, UTF-16/astral offsets, byte-offset vs. whole-buffer `TypedArray` views, source-map gaps, and native-vs-synthetic error classification.
  4. *At-budget scale behavior*: ensure valid inputs near configured caps avoid spread stack overflows (`fn(...arr)`), repeated `.shift()` O(N^2) loops, or quadratic accumulators.
  5. *Secondary boundaries and failure propagation*: check dynamic imports, re-export aliases, disposal/inspection traps, and late-registered listeners so secondary paths preserve diagnostics and surface failures.

## Keep the ledger true

A requirement counts as implemented only when `packages/conformance/ledger.json` maps it to a passing test. Name a test the way Vitest prints it, `<file> > <describe> > <title>`. Edit only the entries for the requirement ids that your change covers.

One test may back at most 8 requirement ids, and a test under `packages/conformance/test/` cannot back a `covered` entry. The ledger check proves that each named test exists and passed, but it cannot prove that the test exercises the requirement. Each PR's spec audit is the control for that.

# Ultracite Code Standards

This project uses **Ultracite**, a zero-config preset that enforces strict code quality standards through automated formatting and linting.

## Quick Reference

- **Format code**: `pnpm exec ultracite fix`
- **Check for issues**: `pnpm exec ultracite check`
- **Diagnose setup**: `pnpm exec ultracite doctor`

Oxlint + Oxfmt (the underlying engine) provides robust linting and formatting. Most issues are automatically fixable.

---

## Core Principles

Write code that is **accessible, performant, type-safe, and maintainable**. Focus on clarity and explicit intent over brevity.

### Type Safety & Explicitness

- Use explicit types for function parameters and return values when they enhance clarity
- Prefer `unknown` over `any` when the type is genuinely unknown
- Use const assertions (`as const`) for immutable values and literal types
- Leverage TypeScript's type narrowing instead of type assertions
- Use meaningful variable names instead of magic numbers - extract constants with descriptive names

### Modern JavaScript/TypeScript

- Write functions as arrow functions assigned to `const`, and define them above where they're used
- Prefer `for...of` loops over `.forEach()` and indexed `for` loops
- Use optional chaining (`?.`) and nullish coalescing (`??`) for safer property access
- Prefer template literals over string concatenation
- Use destructuring for object and array assignments
- Use `const` by default, `let` only when reassignment is needed, never `var`

### Async & Promises

- Always `await` promises in async functions - don't forget to use the return value
- Use `async/await` syntax instead of promise chains for better readability
- Handle errors appropriately in async code with try-catch blocks
- Don't use async functions as Promise executors

### React & JSX

- Use function components over class components
- Call hooks at the top level only, never conditionally
- When a hook dependency rule fires, first check whether the effect is needed, and whether adding the dependency changes when it runs
- Use the `key` prop for elements in iterables (prefer unique IDs over array indices)
- Nest children between opening and closing tags instead of passing as props
- Don't define components inside other components
- In JSX, work out a multi-way condition in a variable or helper above the `return`, not in a chain of ternaries

### Accessibility

- Use semantic HTML first; add ARIA only when no native element fits
- Provide meaningful alt text for images
- Use proper heading hierarchy
- Add labels for form inputs
- Make anything clickable a `<button>` or a link, so it works from the keyboard; don't add key handlers to a `<div>`
- Use semantic elements (`<button>`, `<nav>`, etc.) instead of divs with roles

### Error Handling & Debugging

- Remove `console.log`, `debugger`, and `alert` statements from production code
- Throw `Error` objects with descriptive messages, not strings or other values
- Use `try-catch` blocks meaningfully - don't catch errors just to rethrow them
- Prefer early returns over nested conditionals for error cases

### Code Organization

- Keep functions focused and under reasonable cognitive complexity limits
- Extract complex conditions into well-named boolean variables
- Use early returns to reduce nesting, and put braces around every `if` body, including a one-line guard
- Use a single ternary for a choice between two values. For three or more outcomes, use early returns or a lookup; never nest ternaries
- Group related code together and separate concerns
- Avoid import cycles; move shared code into a module both sides import
- Don't leave TODO or FIXME comments in new code. For an existing one, do the task, delete it if it's done, or leave it; never reword it to get past the linter

### Security

- Add `rel="noopener noreferrer"` when using `target="_blank"` on links
- Avoid `dangerouslySetInnerHTML` unless absolutely necessary
- Don't use `eval()` or assign directly to `document.cookie`
- Validate and sanitize user input

### Performance

- Avoid spread syntax in accumulators within loops
- Use top-level regex literals instead of creating them in loops, unless the regex has the `g` or `y` flag (a shared one keeps its position between calls)
- Avoid barrel files (index files that only re-export other modules) inside an app; a package's entry point is fine
- Use proper image components (e.g., Next.js `<Image>`) over `<img>` tags

### Framework-Specific Guidance

**Next.js:**

- Use Next.js `<Image>` component for images
- Use `next/head` or App Router metadata API for head elements
- Use Server Components for async data fetching instead of async Client Components

**React 19+:**

- Use ref as a prop instead of `React.forwardRef`

**Solid/Svelte/Vue/Qwik:**

- Use `class` and `for` attributes (not `className` or `htmlFor`)

---

## Testing

- Write assertions inside `it()` or `test()` blocks
- Avoid done callbacks in async tests - use async/await instead
- Don't use `.only` or `.skip` in committed code
- Keep test suites reasonably flat - avoid excessive `describe` nesting

## When Oxlint + Oxfmt Can't Help

Oxlint + Oxfmt will catch most mechanical issues automatically. Focus your attention on:

1. **Business logic correctness** - Oxlint + Oxfmt can't validate your algorithms
2. **Meaningful naming** - Use descriptive names for functions, variables, and types
3. **Architecture decisions** - Component structure, data flow, and API design
4. **Edge cases** - Handle boundary conditions and error states
5. **User experience** - Accessibility, performance, and usability considerations
6. **Documentation** - Add comments for complex logic, but prefer self-documenting code

---

Most formatting and common issues are automatically fixed by Oxlint + Oxfmt. Run `pnpm exec ultracite fix` before committing to ensure compliance.
