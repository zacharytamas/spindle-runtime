import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  printWidth: 120,
  semi: false,
  sortPackageJson: false,
  sortImports: {
    "newlinesBetween": false,
    "partitionByNewline": true
  },
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    "**/*.md",
    "packages/conformance/requirements.json",
    "packages/conformance/ledger.json",
    "packages/conformance/fixtures/hello-world/agents/**",
  ],
});
