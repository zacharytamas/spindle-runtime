import { defineConfig } from "oxlint"
import core from "ultracite/oxlint/core"
import vitest from "ultracite/oxlint/vitest"

export default defineConfig({
  env: core.env,
  extends: [core, vitest],
  ignorePatterns: core.ignorePatterns,
  jsPlugins: ["./packages/runtime/lint/spindle.mjs"],
  categories: {
    correctness: "error",
  },
  rules: {
    "no-unused-vars": [
      "error",
      {
        ignoreRestSiblings: true,
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        caughtErrorsIgnorePattern: "^_",
        destructuredArrayIgnorePattern: "^_",
      },
    ],
    // Effect.gen, Effect.fn and the helpers that take a generator run an anonymous function*, so only generators skip names.
    "func-names": ["error", "always", { generators: "never" }],
    // Off: an async function with no await still turns a synchronous throw into a rejection, which the spec's
    // Promise-returning ThreadState methods and definition callbacks rely on. The preset's own
    // typescript/promise-function-async asks for async on these functions, the opposite of this rule.
    "require-await": "off",
    // The four rules below are off because their autofixes, which the agent edit hook applies, break code here.
    // Off: the fix turns `type` into `interface`, and an interface lacks the index signature a Record constraint needs.
    "typescript/consistent-type-definitions": "off",
    // Off: the fix rewrites any "utf8" string literal, including data such as an env var name, not only encoding names.
    "unicorn/text-encoding-identifier-case": "off",
    // Off: the fix turns `() => undefined` into a void callback and drops `return undefined`, which changes inferred types.
    "unicorn/no-useless-undefined": "off",
    // Off: the fix turns str.charAt(i), a string, into str.at(i), a string | undefined.
    "unicorn/prefer-at": "off",
    // Reports what typescript/consistent-type-definitions reports, without its fix, so a person decides each alias.
    "spindle/consistent-type-definitions": "error",
    // Off outside packages/runtime/src, which turns it back on: in tests and scenarios it is style only.
    "unicorn/no-await-expression-member": "off",
    // Off outside packages/runtime/src, which turns it back on: tests, scenarios, fixtures and probes await sequentially by design.
    "no-await-in-loop": "off",
    // Off outside packages/runtime/src, which turns it back on: tests and scripts reuse short names like id and round.
    "no-shadow": "off",
    // Off outside packages/runtime/src, which turns it back on: tests, scenarios, fixtures and probes use new Promise
    // for timer sleeps, test gates, listener bridges and never-settling fixtures.
    "promise/avoid-new": "off",
    // Off outside packages/runtime/src, which turns it back on: crypto and binary test fixtures use intentional bit ops.
    "no-bitwise": "off",
    // Two-argument .then(onFulfilled, onRejected) handles only the original promise's rejection without catching
    // throws from onFulfilled, which is intentional in request settlement, listener cleanup and test outcome helpers.
    "promise/prefer-catch": "off",
    "promise/catch-or-return": ["error", { allowThen: true }],
    // Off: the rule is AST-only and mistakes Effect v4's data-first Effect.catch(eff, fn) for Promise.catch(fn);
    // TypeScript already enforces arity on both.
    "promise/valid-params": "off",
    // Off: its name-based heuristic flags any parameter named `error` or `callback`, false-positiving on Effect
    // catch/catchTag/tapError handlers, Promise .catch handlers, and the Callback class.
    "promise/prefer-await-to-callbacks": "off",
    // Kebab-case, or PascalCase for a module named after the Effect service or class it exports, as ThreadStore.ts.
    "unicorn/filename-case": ["error", { cases: { kebabCase: true, pascalCase: true } }],
    // Off: oxfmt handles line breaks without semicolons, and ++/-- is idiomatic in loops and counters here.
    "no-plusplus": "off",
    // Off: Effect v4 defines Data.TaggedError and Context.Service types as classes, which belong together in their
    // owning modules rather than one file per error.
    "max-classes-per-file": "off",
    // Allow `override get message()` on Data.TaggedError subclasses and `toJSON()` protocol methods.
    "class-methods-use-this": ["error", { ignoreOverrideMethods: true, exceptMethods: ["toJSON"] }],
    // Enforce destructuring on declarations; destructuring reassignments without semicolons require leading `;({ x } = y)`.
    "prefer-destructuring": [
      "error",
      {
        VariableDeclarator: { array: true, object: true },
        AssignmentExpression: { array: false, object: false },
      },
    ],
    // Off: Effect.gen adds an intermediate scope that makes grandparent-capturing helpers look unscoped, and one-off
    // helpers read better beside their sole caller or test than hoisted to module scope.
    "unicorn/consistent-function-scoping": "off",
    // Off: the rule is AST-only and flags Effect's data-first two-argument Effect.map, Effect.flatMap, Option.map,
    // Result.map and Flag.filter calls as Array#map(fn, thisArg).
    "unicorn/no-array-method-this-argument": "off",
    // Keep multi-line SQL/effect if-else blocks readable while preferring ternaries for single-line branches.
    "unicorn/prefer-ternary": ["error", "only-single-line"],
    "typescript/no-explicit-any": "error",
    "unicorn/no-useless-spread": "off",
    "unicorn/no-new-array": "off",
    "unicorn/prefer-node-protocol": "error",
    "spindle/no-relative-import": "error",
    "no-restricted-imports": [
      "error",
      {
        patterns: [
          {
            group: ["#runtime/platform/**"],
            message: "Use #platform to select the adapter for the current runtime.",
          },
        ],
      },
    ],
  },
  overrides: [
    {
      files: vitest.overrides?.[0]?.files ?? [],
      plugins: ["vitest"],
      rules: {
        // @effect/vitest runs a test body through it.effect and it.live, and Effect.fn / Effect.gen define lazy test
        // helpers that only run when yielded inside a test.
        "vitest/no-standalone-expect": [
          "error",
          { additionalTestBlockFunctions: ["it.effect", "it.live", "it.effect.each", "Effect.fn", "Effect.gen"] },
        ],
        // A scenario test checks several facets of one run. Past 10, split the test or exempt its file with a reason.
        "vitest/max-expects": ["error", { max: 10 }],
        // expect(value, message) reports a failure with context, such as a process's stderr. The rule accepts only a literal
        // message by default, and the type check keeps the message a string.
        "vitest/valid-expect": ["error", { maxArgs: 2 }],
        // Off: the fix titles a describe with a function, and Vitest prints that function's runtime name. Functions
        // built by Effect.fn have none, so tests print as <anonymous>, and a rename renames the tests the ledger maps.
        "vitest/prefer-describe-function-title": "off",
        // Off: node:sqlite returns rows with a null prototype, so toStrictEqual fails a row against an object literal on
        // Node and passes on Bun. toEqual is right for rows, and code-built values already use toStrictEqual.
        "vitest/prefer-strict-equal": "off",
        // Off: toBe(true) passes only for true, and toBeTruthy for any truthy value. The tests use the stricter matcher.
        "vitest/prefer-to-be-truthy": "off",
        "vitest/prefer-to-be-falsy": "off",
        // Off: top-level tests are idiomatic here (the rule misses it.effect/it.live in 59 other test files anyway),
        // and keeping suites flat keeps conformance ledger test names shorter and stable.
        "vitest/require-top-level-describe": "off",
        // Allow Vitest's expectTypeOf and local assertion helpers named assert* (such as assertLift).
        "vitest/expect-expect": ["error", { assertFunctionNames: ["expect", "expectTypeOf", "assert*"] }],
      },
    },
    {
      files: ["packages/runtime/**"],
      rules: {
        "spindle/no-node-spawn": "error",
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "#runtime/platform/**",
                  "node:*",
                  "node:*/**",
                  "bun",
                  "bun:*",
                  "@effect/platform-node",
                  "@effect/platform-node/**",
                  "@effect/platform-bun",
                  "@effect/platform-bun/**",
                  "@effect/sql-sqlite-node",
                  "@effect/sql-sqlite-node/**",
                  "@effect/sql-sqlite-bun",
                  "@effect/sql-sqlite-bun/**",
                ],
                message:
                  "Only packages/runtime/src/platform/ may import a runtime module or a platform package. Use an Effect service or import from #platform.",
              },
            ],
          },
        ],
        "no-restricted-globals": [
          "error",
          {
            name: "process",
            message:
              "Only packages/runtime/src/platform/ may use a runtime global. Use an Effect service or import from #platform.",
          },
          {
            name: "Bun",
            message:
              "Only packages/runtime/src/platform/ may use a runtime global. Use an Effect service or import from #platform.",
          },
          {
            name: "Buffer",
            message:
              "Only packages/runtime/src/platform/ may use a runtime global. Use an Effect service or import from #platform.",
          },
        ],
      },
    },
    {
      files: ["packages/runtime/src/**"],
      rules: {
        "spindle/no-hole-skipping-check": "error",
        "spindle/describe-thrown-value": "error",
        "spindle/no-unsafe-cast": "error",
        // A bare await marks where other work can interleave, and one bound read gives one snapshot of state.
        "unicorn/no-await-expression-member": "error",
        // Most runtime code uses Effect rather than await; an async loop at the Promise edge should justify being sequential.
        "no-await-in-loop": "error",
        // Keep core runtime scopes unambiguous; self-initializations like `const x = list.find((x) => ...)` are fine.
        "no-shadow": ["error", { ignoreOnInitialization: true }],
        // Production code should use Effect primitives or async/await rather than raw new Promise wrappers.
        "promise/avoid-new": "error",
        // Catch accidental `&` / `|` typos in production code.
        "no-bitwise": "error",
      },
    },
    {
      files: ["packages/runtime/src/untrusted.ts"],
      rules: {
        "spindle/no-hole-skipping-check": "off",
        "spindle/describe-thrown-value": "off",
      },
    },
    {
      files: ["packages/runtime/src/platform/**"],
      rules: {
        "no-restricted-imports": "off",
        "no-restricted-globals": "off",
        // #platform resolves to node.ts or bun.ts as the runtime's platform entry point, re-exporting shared.ts.
        "oxc/no-barrel-file": "off",
        "spindle/no-platform-barrel": "error",
      },
    },
    {
      files: ["packages/runtime/src/cli/**"],
      rules: {
        "spindle/no-heavy-cli-import": "error",
      },
    },
    {
      files: [
        "packages/runtime/src/cli/*-handler.ts",
        "packages/runtime/src/cli/shared.ts",
        "packages/runtime/src/cli/database.ts",
        "packages/runtime/src/cli/human-answer.ts",
        "packages/runtime/src/cli/route-report.ts",
        "packages/runtime/src/cli/tool-input.ts",
        "packages/runtime/src/cli/validate-package.ts",
      ],
      rules: {
        "spindle/no-heavy-cli-import": "off",
      },
    },
    {
      files: ["packages/*/test/**"],
      rules: {
        "spindle/no-shared-vi-mock": "error",
      },
    },
    {
      // Kept in sync with vitest.config.ts's isolate: true project by packages/runtime/test/lint/vitest-isolation.test.ts.
      files: ["packages/runtime/test/platform.test.ts", "packages/runtime/test/execution/durable-stop.test.ts"],
      rules: {
        "spindle/no-shared-vi-mock": "off",
      },
    },
    {
      files: ["packages/runtime/scripts/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["#runtime/platform/**"],
                message: "Use #platform to select the adapter for the current runtime.",
              },
            ],
          },
        ],
        "no-restricted-globals": "off",
      },
    },
    {
      // A migration file is named for its id, NNNN_name, which every existing database records.
      files: ["packages/runtime/src/store/migrations/**"],
      rules: {
        "unicorn/filename-case": "off",
      },
    },
    {
      // Spindle names each definition after its file, so these names are the definition names the agent exposes.
      files: ["packages/code-reviewer/agents/**"],
      rules: {
        "unicorn/filename-case": "off",
      },
    },
    {
      files: ["packages/conformance/fixtures/**", "packages/web/src/examples/**"],
      rules: {
        "spindle/no-relative-import": "off",
        "no-restricted-imports": "off",
        "unicorn/no-empty-file": "off",
        // Spindle names each definition after its file, so fixture and example names are the definition names the tests use.
        "unicorn/filename-case": "off",
        // Fixtures and examples are standalone user projects with minimal stub handlers and hooks like `execute: async () => {}`.
        "no-empty-function": "off",
      },
    },
  ],
})
