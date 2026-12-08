# Conformance Review Rules

## What to Flag
- **Ledger accuracy (`ledger.json`):** Flag any `covered` entry where the mapped test does not actually exercise the claimed requirement ID, where a test backs more than 8 requirement IDs, or where an entry is backed by a test under `packages/conformance/test/`.
- **Spec disagreements:** Flag disagreements between the Standard Agent Specification 0.2.0 text and `@standardagents/spec` that are not recorded in `packages/conformance/DIVERGENCES.md`.

## What to Ignore
- **Fixtures (`packages/conformance/fixtures/`):** Do not flag relative imports, intentionally malformed/invalid definitions, or weird user-code patterns inside `fixtures/`—these are test agent projects loaded as user code.
