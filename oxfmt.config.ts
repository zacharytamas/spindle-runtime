import { defineConfig } from "oxfmt"
import ultracite from "ultracite/oxfmt"

export default defineConfig({
  ...ultracite,
  printWidth: 120,
  semi: false,
  // The preset's "es5" drops the trailing comma after parameters and arguments. Keep oxfmt's default.
  trailingComma: "all",
  sortPackageJson: false,
  sortImports: {
    newlinesBetween: false,
    partitionByNewline: true,
  },
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    "**/*.md",
    "packages/conformance/requirements.json",
    "packages/conformance/ledger.json",
    "packages/conformance/fixtures/hello-world/agents/**",
  ],
})
