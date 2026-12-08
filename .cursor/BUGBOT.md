# Bugbot Review Rules

## Context
- **Runtime:** Spindle is a self-hosted TypeScript runtime for Standard Agent Specification 0.2.0, built on **Effect v4** and tested on both **Node** and **Bun**.
- **Effect v4:** Do not suggest Effect v3 APIs or `@effect/platform` / `@effect/sql` (those stopped at 0.x and are intentionally not dependencies).
- **Platform boundary:** Core code imports Effect services and `#platform` only. Only `packages/runtime/src/platform/` and `packages/runtime/scripts/` may import Node/Bun modules or use `process`, `Bun`, or `Buffer` globals.

## What to Flag
- **Correctness & durability:** Logic bugs, race conditions, resource/handle leaks, broken interruption or error handling, and data loss.
- **Normal-path secret leaks:** Secrets leaking into logs, stored records, diagnostics, system prompts, or runtime-generated errors.
- **Clean-room violations:** Any import, dependency, or reference to `@standardagents/builder`, `@standardagents/cloudflare`, `@standardagents/openai`, `@standardagents/openrouter`, or other proprietary Standard Agents packages.
- **Dynamic relative imports:** `import(expr)` where a variable could resolve to a relative path (oxlint catches literal relative imports, not variables).
- **Subprocess execution:** Child processes running source files must spawn `platformName` from `#platform` (not `"node"`) and pass `--conditions=spindle-source`.

## What to Ignore
- Formatting, import sorting, and lint rules already enforced by `pnpm check` (oxfmt, oxlint with the rules in `packages/runtime/lint/`, and Effect language service).
- Style nitpicks, naming preferences, or summary/praise comments. Keep comments concise and actionable.
