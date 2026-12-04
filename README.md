# Spindle

Spindle is a self-hosted runtime for [Standard Agent Specification](https://standardagentspec.org/) 0.2.0, written in TypeScript on Effect v4. It runs on Node and on Bun.

## What works today

Spindle runs Standard Agents projects from an `agents/` directory and stores threads in SQLite. Milestones M1, M1c, M2a, M2b, and M3a have shipped. Five parts of M3b, subagents, have landed. Its cleanup and M3b-6, which lets a handle on another thread do everything the spec allows, are next.

- Project loading and validation for local `agents/` definitions and packed packages.
- Durable SQLite storage for threads, messages, queues, key-value data, thread environment values, and per-thread file trees.
- Process-bound execution claims, cross-process message queueing, and lost-execution recovery.
- Single-prompt and two-prompt agents, handler sides, session turns with `maxSessionTurns`, `forceTurn`, `stopSession`, and direct `invokeTool` and `runAgent` calls.
- Function tools, prompt tools, handoff tools, session tools, and lifecycle hooks with configurable timeouts.
- Typed thread environment values (`setEnv`), validated thread arguments in prompt interpolation, and secret redaction across tool output, hooks, and model requests.
- Per-thread file storage through `ThreadState`, new file attachments from tools and queued messages, and recent PNG, JPEG, GIF, and WebP image attachments sent to vision models.
- Subagents: child threads with a registry and lifecycle tools, a child's session close delivered to its parent, blocking waits, files and scoped values copied across threads, `setEnv` propagation to descendants, immediate children, and the parent hooks a child requires.
- An OpenAI-compatible provider (`openaiCompatible`) and a JSON-scripted provider (`--script`) for local testing.
- CLI commands for validating projects, running agents, chatting, sending messages, checking status, and recovering threads.

## Requirements

- Node 22.19.0 or later, or Bun 1.4.5 or later.
- pnpm 12 (`package.json` pins `pnpm@12.23.0`).

## Install, build, and check

```sh
pnpm install
pnpm build
pnpm check
```

`pnpm build` writes the compiled output to `packages/runtime/dist`. `pnpm check` runs Biome, `effect-tsgo`, Vitest, the requirement check, and the ledger check. To run the same checks under Bun, run `bun --bun run check`.

## CLI

Run the compiled CLI with `node packages/runtime/dist/cli/main.js` or `bun packages/runtime/dist/cli/main.js`. Pass `--version` to print the version, spec version, and active platform. Pass `--help` to any command to see all flags.

```sh
node packages/runtime/dist/cli/main.js --version
node packages/runtime/dist/cli/main.js validate ./my-project
node packages/runtime/dist/cli/main.js run my-agent --dir ./my-project --db ./threads.sqlite -m "Hello"
node packages/runtime/dist/cli/main.js chat my-agent --dir ./my-project --db ./threads.sqlite
```

Subcommands:

- `validate [<dir>]` loads definitions in a project directory (default `.`) and reports issues. Flags are `--list`, `--json`, and `--load-timeout`.
- `run <agent>` sends one message to an agent and prints its replies. Without `--db`, the thread lives in memory and ends with the run. Flags are `--message` (`-m`), `--dir`, `--db`, `--script`, `--trace`, `--dump-requests`, `--tool-timeout`, `--hook-timeout`, and `--load-timeout`.
- `chat <agent>` opens an interactive chat on one thread until end of input or Ctrl-C. Pass `--thread` with `--db` to resume an existing thread. Flags are `--dir`, `--db`, `--thread`, `--script`, `--tool-timeout`, `--load-timeout`, `--full-results`, `--trace`, and `--dump-requests`.
- `send <thread>` sends one message to an existing thread in `--db`. An idle thread runs in this process, and a running thread queues the message before its next model call. Flags are `--message` (`-m`), `--dir`, `--db`, `--script`, `--trace`, `--dump-requests`, `--tool-timeout`, `--hook-timeout`, and `--load-timeout`.
- `status <thread>` prints a thread's run status (`idle`, `running`, or `failed`), reason, timestamp, and queue count. Flag is `--db`.
- `recover <thread>` settles a thread whose execution was lost. Flags are `--db`, `--discard-failed`, and `--force`.

Global flags on every command are `--help` (`-h`), `--version` (`-v`), `--wizard`, `--completions`, and `--log-level`.

## Examples

After running `pnpm install && pnpm build`, you can exercise the runtime against the conformance fixtures under `packages/conformance/fixtures/`. Every command below also works with `bun` in place of `node`.

### Validate a project

Inspect all definitions in a valid fixture project, or see validation errors on an invalid one:

```sh
node packages/runtime/dist/cli/main.js validate packages/conformance/fixtures/agents-basic --list
node packages/runtime/dist/cli/main.js validate packages/conformance/fixtures/invalid/both-sides-human
```

### Run an agent with tools (no API key required)

Pass `--script` to drive the model side from a JSON script instead of calling a live provider. The `step-loop` fixture's `two-tools.json` script calls `write_note` and `read_note` through `ThreadState` key-value storage and then returns a final reply:

```sh
node packages/runtime/dist/cli/main.js run assistant \
  --dir packages/conformance/fixtures/step-loop \
  --script packages/conformance/fixtures/step-loop/scripts/two-tools.json \
  -m "Save color as blue and read it back"
```

Add `--trace` to print each phase of the step loop and `--dump-requests` to print the JSON requests sent to the provider (with secrets redacted and binary payloads summarized by byte count):

```sh
node packages/runtime/dist/cli/main.js run assistant \
  --dir packages/conformance/fixtures/step-loop \
  --script packages/conformance/fixtures/step-loop/scripts/two-tools.json \
  --trace \
  --dump-requests \
  -m "Save color as blue and read it back"
```

### Persist a thread in SQLite, check status, and continue

Pass `--db` to persist the thread. `run` prints `spindle: thread <thread-id>` on stderr:

```sh
node packages/runtime/dist/cli/main.js run assistant \
  --dir packages/conformance/fixtures/step-loop \
  --script packages/conformance/fixtures/step-loop/scripts/two-tools.json \
  --db /tmp/spindle.sqlite \
  -m "Save color as blue"
```

Inspect the thread's status, send a follow-up message, or resume it in an interactive chat session:

```sh
node packages/runtime/dist/cli/main.js status <thread-id> --db /tmp/spindle.sqlite

node packages/runtime/dist/cli/main.js send <thread-id> \
  --dir packages/conformance/fixtures/step-loop \
  --script packages/conformance/fixtures/step-loop/scripts/text-reply.json \
  --db /tmp/spindle.sqlite \
  -m "Anything else?"

node packages/runtime/dist/cli/main.js chat assistant \
  --dir packages/conformance/fixtures/step-loop \
  --script packages/conformance/fixtures/step-loop/scripts/text-reply.json \
  --db /tmp/spindle.sqlite \
  --thread <thread-id>
```

### Two-prompt agents and per-thread files

Run a two-prompt agent (`pair`, where both sides are backed by prompts up to `maxSessionTurns`) or exercise per-thread file storage (`writeFile` / `readFile`):

```sh
node packages/runtime/dist/cli/main.js run pair \
  --dir packages/conformance/fixtures/sides \
  --script packages/conformance/fixtures/sides/scripts/pair.json \
  --trace \
  -m "Start review"

node packages/runtime/dist/cli/main.js run assistant \
  --dir packages/conformance/fixtures/files \
  --script packages/conformance/fixtures/files/scripts/write_read.json \
  -m "Write and read a file"
```

### Subagents

The `subagents` fixture exercises spawning child threads, maintaining the child registry, messaging across handles, and waiting for the whole subtree to settle. Its scripts use `byModel` so the parent (`lead`) and child (`researcher`) models each read their own scripted responses, and `run` prefixes child output with the child's name (such as `[r1]`):

```sh
node packages/runtime/dist/cli/main.js run lead \
  --dir packages/conformance/fixtures/subagents \
  --script packages/conformance/fixtures/subagents/scripts/01-spawn.json \
  -m "Research tides"

node packages/runtime/dist/cli/main.js run lead \
  --dir packages/conformance/fixtures/subagents \
  --script packages/conformance/fixtures/subagents/scripts/02-message-list.json \
  -m "Research and check in"
```

See [packages/conformance/fixtures/subagents/README.md](packages/conformance/fixtures/subagents/README.md) for the full set of subagent fixture scripts.

### Chat with a live OpenAI-compatible model

The `hello-world` fixture configures `openaiCompatible` from `SPINDLE_TEST_BASE_URL`, `SPINDLE_TEST_API_KEY`, and `SPINDLE_TEST_MODEL`:

```sh
SPINDLE_TEST_BASE_URL=https://api.openai.com/v1 \
SPINDLE_TEST_API_KEY=sk-... \
SPINDLE_TEST_MODEL=gpt-4o-mini \
node packages/runtime/dist/cli/main.js chat assistant \
  --dir packages/conformance/fixtures/hello-world
```

## Roadmap

[docs/plans/milestones.md](docs/plans/milestones.md) says where the work stands, what each remaining milestone owes, and what no milestone owes. Version 1 covers M1 through M4.

- M3b closes with its cleanup pull request and M3b-6, which widens handles on other threads to match the spec. [docs/design/subagents.md](docs/design/subagents.md) describes subagents as built.
- M4 adds a long-lived HTTP server on Node and Bun, scheduled effects, `decide()`, thread endpoints, and encryption at rest for thread environment values.
- M5 adds the Thread Client API over HTTP and WebSocket.
- M6 adds sandboxed `runCode` execution.
- M7 adds model fallbacks and pricing, provider tools, type registry generation, agent skills, and runtime streams.
- Users support waits until the Users page leaves Draft.

## Conformance

`packages/conformance/requirements.json` holds 1006 normative statements extracted from the spec commit pinned in `packages/conformance/spec.lock.json`. `packages/conformance/ledger.json` maps each statement to a status and to the passing tests that cover it. A statement counts as implemented only when the ledger names a passing test for it.

Current ledger counts:

- 594 covered
- 30 partial
- 295 planned
- 61 deferred
- 26 not-testable

[packages/conformance/DIVERGENCES.md](packages/conformance/DIVERGENCES.md) documents disagreements between the spec text and `@standardagents/spec`, along with runtime limits.

To check `requirements.json` against the pinned spec, run `node scripts/spec-requirements.mjs --refresh --check`. To rewrite it after updating the pinned commit, run `node scripts/spec-requirements.mjs --refresh` and then `node scripts/seed-ledger.mjs` to add ledger entries for new ids.

## License

MIT. See [LICENSE](LICENSE).
