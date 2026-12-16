---
title: Getting started
description: Run a Spindle agent from a local checkout without a model key.
---

This guide runs an agent from a local checkout of the [Spindle repository](https://github.com/zacharytamas/spindle-runtime). It needs no model key.

## Requirements

Use Node 22.19.0 or later and pnpm 12. The workspace pins pnpm 12.23.0. The compiled CLI also runs under Bun 1.4.5.

## Run an agent

From the repository root, build once, then run the compiled CLI.

```sh
pnpm install
pnpm build
cli=packages/runtime/dist/cli/main.js
project=packages/conformance/fixtures/step-loop
node "$cli" --version
node "$cli" validate "$project" --list
node "$cli" run assistant --dir "$project" \
  --script "$project/scripts/two-tools.json" \
  -m "Save color as blue and read it back"
```

The script supplies the model responses. Spindle executes the real `write_note` and `read_note` tools, prints `color is blue` in the read result, and finishes after two steps. Without `--db` this thread lives only in memory.

Try `--trace` to follow execution or `--dump-requests` to inspect the provider requests. Treat diagnostic output as sensitive.

Replace `node` with `bun` to run the compiled CLI under Bun.

## Install the `spindle` command

To install the global `spindle` command from a local checkout, run `npm install -g ./packages/runtime` after `pnpm build`.
