# A server (M4) plan

**Not started.** M4 ends version 1. `docs/design/server.md` holds the rules, and "note rule N" below is its rule N. `docs/plans/milestones.md` says where the work stands.

M4 splits into six pull requests, run in order, each from `main` after the one before it lands (rule 3). The first two change no behavior a user sees. They come first because the server needs both: M4-1 keeps every transaction free of configuration reads, and M4-2 fixes the on-disk format of environment values before anything else writes them.

| PR | What it builds | Needs | Ledger ids |
|---|---|---|---|
| M4-1 | Configuration read once | | none |
| M4-2 | Encryption at rest | M4-1 | 3 |
| M4-3 | The server, keys, and thread endpoints | M4-1 | 15 |
| M4-4 | Scheduled effects | M4-3, for note rule 18 | 11 |
| M4-5 | `decide()` | | 16 |
| M4-6 | Scoped-variable bootstrap | M4-2, M4-3 | 5 |

The 50 ids add up to the 39 planned, 8 partial, and 3 deferred entries that the ledger tags M4. M4-5 depends on nothing, so it may run beside another pull request while rule 3 allows it.

## How each pull request runs

- **The brief.** One page in `docs/plans/briefs/m4-<n>.md`: the note rules it builds, the modules below, the failure modes below, and a cap of 60 lines per function (rule 1). It carries the clean-room, Effect v4, platform-folder, and import rules of `CLAUDE.md`. No new responsibility goes into `execution/thread-state.ts` or `execution/assemble.ts` beyond wiring a member.
- **Tests first.** GPT-6.2 Astra writes the failing scenarios from the spec text and the note, and Claude Opus 5.5 builds (rule 5). In Claude Code, Astra is reached through T3's `delegate_task`. A review that runs on the session model instead is not cross-family, and the pull request body says so.
- **Review.** A behavior audit for M4-2 to M4-6, and a reading review for M4-1, which is a refactor with a behavior guard. Findings block only under rule 4. At most two fix rounds.
- **Checks.** One test file while iterating. The full check runs once at the end, on Node and on Bun (rule 7). Each pull request sets its ledger entries and its `DIVERGENCES.md` entries, and adds the statements that carry no keyword (listed below) to `requirements.extra.json`.
- **Performance** is reported and not gated (rule 6). One guard applies: the control poll's cost must not grow with the number of threads or the length of one (note rule 18).

## M4-1. Configuration read once

- **Scope.** Note rules 21 to 23. Each command, and `serve`, takes a snapshot of every name that the registry names, and of the `SPINDLE_` settings, at startup. Every derivation reads the snapshot. A read of a name outside the snapshot inside a transaction is a defect. `env` and `instanceEnv` hide `SPINDLE_` names, and read any other name outside the snapshot from the live provider. The declaration memo is keyed by the snapshot. A create resolves its transfers, classifies its child, and spawns its immediate tree from the snapshot inside its transaction. It closes follow-up items 9 and 10.
- **Deletes.** `DeclarationsPending`, `RETRIES`, `exhausted`, and the waiting branch of `derivedNow`, but only once a test shows that derivation cannot wait when configuration is a snapshot. If something else can make it wait, such as a lazy definition load, the brief names that thing and keeps the branch.
- **Ledger.** None. Every existing test passes unchanged. New tests cover four cases. A provider whose reads never settle is never read inside a transaction. A value changed in the live provider after startup is not seen. User code reads an undeclared name from the live provider. `instanceEnv('SPINDLE_ENCRYPTION_KEY')` returns `undefined`.
- **Modules.** A new `execution/config-snapshot.ts`, plus `execution/call-context.ts`, `execution/env.ts`, `execution/scoped-env.ts`, `execution/registry-secrets.ts`, `execution/subagents.ts`, `execution/relayed-code.ts`, `providers/config.ts`, `store/model.ts`, and `cli/shared.ts`.
- **Failure modes.** The enumeration misses a name, such as a nested-only tool's variable, a provider slot of a model that only a handoff reaches, or an immediate child's `scopedEnv`. The defect rule must turn each miss into a failing test, never into an absent value. A provider that hangs at startup holds startup, and no run starts. A name present in both the snapshot and the live provider is read from the snapshot only.

## M4-2. Encryption at rest

- **Scope.** Note rules 24 to 28. `seal`, `open`, and `keyId` over `node:crypto` in the platform module. One codec in a new `store/sealed.ts`, used by every write and by `toThreadEnv`. The `setEnv` walk and the transfer insert seal one value per row. Migration `0017_keyring`. The key check at open for `run`, `send`, and `chat`, and a random key for `:memory:`.
- **Ledger.** `specification:threads:274ed7a7`, `specification:tools:462ec47b`, and `infrastructure:runtime:021cec7c` become covered. It removes the bullet "Thread environment values persist in plain text" from `DIVERGENCES.md`.
- **Modules.** `platform/Platform.ts`, `platform/shared.ts`, `store/sealed.ts`, `store/ThreadStore.ts`, `store/SubagentStore.ts`, `store/model.ts`, `store/database.ts`, `store/sqlite.ts`, `store/migrations/0017_keyring.ts`, and `cli/shared.ts`.
- **Failure modes.** The `INSERT … SELECT` of the `setEnv` walk copies one value into every descendant, so it would break the associated data. A test reads every row with raw SQL and checks the envelope and that the row opens. A secret check (`refuseHeld`, `classifiedAt`) compares ciphertext instead of plaintext. Bun's AES-GCM differs from Node's, so the round-trip test runs on both. A wrong key writes before it refuses. An error message holds the key or a value.

## M4-3. The server, keys, and thread endpoints

- **Scope.** Note rules 1 to 20. `spindle serve`, plus `spindle key add` and `spindle key revoke`. `HttpServerLive` in the platform module. The request order of rule 3, the path matcher of rule 4, the caller resolver and policy, and endpoint loading from `agents/api/` and packed `threadEndpoints`. The at-rest invocation with its deadline and disconnect. The error bodies. The server's supervisor, which watches every tree, keeps per-thread memory bounded, and exits in order. Migration `0018_api_keys`, if the operator takes option A of note decision 1.
- **Ledger.** Planned: `distribution:packaging:d00eb5d2`, `specification:threads/endpoints:565fde58`, `specification:threads/endpoints:da04df66`, `specification:threads/endpoints:06a36156`, `specification:threads/endpoints:261291fb`, `specification:threads/endpoints:51c47124`, `specification:threads/endpoints:a89e68dd`, `specification:threads/endpoints:8f757f62`, `specification:threads/endpoints:a9652b83`, `specification:threads/endpoints:0e60eb84`, and `specification:threads:b83b63ca`. Partial: `infrastructure:runtime:70e01371`, `specification:threads:b680018e`, `specification:threads:09150a13`, and `specification:threads:a6a82eec`.
- **Modules.** A new `src/server/` folder (`serve.ts`, `routes.ts`, `match.ts`, `auth.ts`, and `endpoint.ts`), `cli/serve.ts`, `cli/key.ts`, `cli/main.ts`, `platform/node.ts`, `platform/bun.ts`, `platform/Platform.ts`, `registry/definition.ts`, `registry/load-directory.ts`, `registry/load-packages.ts`, `registry/validate.ts`, `store/RunStore.ts` (the obligation read across the database), and `execution/ThreadSupervisor.ts` (the scope and the bounded maps only).
- **Failure modes.** Every row of note section 13 that names a request. A path with `..`, `%2F`, or an empty segment reaches a handler. A handler streams a body that reads `state` after it returned. A client disconnect interrupts the fiber, but the user's promise runs on, so its writes must be refused. A CLI command and the server share one file. A poll scans every thread, which a database of 10,000 threads shows. A settled thread leaves an entry in a supervisor map. Node and Bun convert `Request` differently, in body streaming or `req.signal`.
- **Live lane.** Boot `spindle serve` on Node and on Bun against a fixture project. Add a key, call an `authenticated` endpoint and a `public` one with and without the key, and read the statuses.

## M4-4. Scheduled effects

- **Scope.** Note rules 29 to 33. Migration `0019_effects`. `scheduleEffect`, `getScheduledEffects`, and `removeScheduledEffect`. The control poll's direct claim of a due effect, an effect variant of `directExecution`, the settlement that deletes the row, the recovery that clears `flow_id`, the terminate cascade, and the reason `effect`.
- **Ledger.** Planned: `specification:effects:65e76fed`, `specification:effects:dcb27a3b`, `specification:effects:34bb2d17`, `specification:effects:90890926`, `specification:effects:d9d74d81`, `specification:effects:b0cdd3c5`, and `infrastructure:runtime:670aa282`. Partial: `infrastructure:runtime:cca93b6d`, `specification:handlers:54c3a9d8`, `specification:handlers:16efc360`, and `specification:threads:a22d57c1`, which stays partial with milestone M7 for its missing-skills half. `specification:effects:b0cdd3c5` asks handlers to be idempotent. Its test is the rerun after a lost run, and the audit decides whether that is enough to call it covered or whether it is not testable.
- **Modules.** A new `execution/effects.ts` and a new `store/effects.ts`, plus `execution/direct.ts`, `execution/ThreadSupervisor.ts` (the poll hook only), `store/RunStore.ts` (claim, settle, recovery, and terminate), `store/sqlite.ts`, and `execution/thread-state.ts` (three members).
- **Failure modes.** Two processes claim one due effect. A removal races the claim. An effect becomes due on a terminated thread. The effect's definition is removed before it runs. The arguments hold a known secret. The effect's own `queueMessage` must start the thread after the direct run. A Ctrl-C stop must withhold effect claims as it withholds other starts. A run lost with a killed process must run again. A thread that never comes to rest holds its effects, which is the accepted limit.

## M4-5. `decide()`

- **Scope.** Note rules 34 to 36. `decide` on every handle, provider configuration through `providers/config.ts`, the `kind` check, the request's redaction, the joined signal, and the result returned unchanged. It adds a scripted decision provider to `packages/conformance/src`.
- **Ledger.** `infrastructure:runtime:e4001a8f`, `specification:threads/decisions:19102d02`, `specification:threads/decisions:1d4a469a`, `specification:threads/decisions:826e27a3`, `specification:threads/decisions:d6a8fa2c`, `specification:threads/decisions:b696acd6`, `specification:threads/decisions:101d5668`, `specification:threads/decisions:7957b9cc`, `specification:threads/decisions:c9e5fbf1`, `specification:threads/decisions:13a1205f`, `specification:threads/decisions:3ed91480`, `specification:threads/decisions:25faa539`, `specification:threads/decisions:9e8b1434`, `specification:threads/decisions:1932833d`, `specification:threads/decisions:261d6711`, and `specification:threads/decisions:fb332b10`. The three provider-only statements of note rule 36 follow note decision 5.
- **Modules.** A new `execution/decide.ts`, `execution/thread-state.ts` (one member), and `packages/conformance/src`.
- **Failure modes.** A provider's error holds a secret. A provider returns probabilities that do not sum to 1, which must come back unchanged. The caller's signal aborts, or the handle expires, mid-call. The factory is a model provider with no `kind`. A decision provider's config slots fall outside the snapshot, so they are read live, outside any transaction.

## M4-6. Scoped-variable bootstrap

- **Scope.** Note rules 37 to 40. Migration `0020_env_requests`. The create's refusal writes a request. GET and POST at `variables/{requestId}`. POST stores, admits, and deletes in one transaction. Terminate deletes requests.
- **Ledger.** `infrastructure:runtime:875c2e22`, `infrastructure:runtime:100eb1d6`, `infrastructure:runtime:c36ba9d1`, `specification:subagents:c300b4f1`, and `specification:subagents:1c066041`. It removes the section "subagent_env_required has no bootstrap request id" from `DIVERGENCES.md`.
- **Modules.** `execution/scoped-env.ts`, `execution/subagents.ts` (the refusal path only), a new `server/bootstrap.ts`, `store/SubagentStore.ts`, and `store/migrations/0020_env_requests.ts`.
- **Failure modes.** `setEnv`, the admission, and the deletion may not compose into one transaction. If they do not, the brief orders them so that a crash leaves a state a retry can finish: the values first, then the admission and the deletion together. A value appears in an error body or a log line. A name outside `required` is stored. The parent is terminated between GET and POST. The queued create fails again, and its result must carry the new request id. A blocking relationship's queued call must wait.

## Proposed `DIVERGENCES.md` entries

Each pull request adds its own entries. None is added now.

1. **An effect schedule is checked at the call** (M4-4). Handlers §2, `specification:handlers:54c3a9d8`, asks for the check at definition time. No definition declares an effect schedule, so `scheduleEffect` refuses a name that resolves to no effect when it is called.
2. **Thread endpoints come from `defineThreadEndpoint` only** (M4-3). The package's `PackedExports.threadEndpoints` allows `MarkedThreadEndpoint | Controller`. The pages define only `defineThreadEndpoint`, so Spindle reports a `Controller` there as a definition issue. The statement that packed endpoints are exported under `threadEndpoints` carries no keyword and is added to `requirements.extra.json`.
3. **Endpoint files live under `agents/api/`** (M4-3). This is a reading, because the spec names no directory and Examples §9 uses `agents/api/`.
4. **Runtime routes match first** (M4-3 and M4-6). Client API §2 item 2 (`specification:threads/client-api:d9e56a97`) reserves `messages`, `fs`, `stop`, and `stream`, and not `variables`. Runtime §7.5 puts the bootstrap there. Validation reports a package endpoint whose path a runtime route shadows.
5. **Limits that Spindle sets** (M4-3). Add the endpoint deadline of 30 seconds (504) and the body cap of 16 MiB (413) to the section "Limits that Spindle sets where the spec allows one".
6. **A due effect waits for a running thread** (M4-4). This is a reading of Threads §4 against Runtime §2 (`infrastructure:runtime:cca93b6d`). An effect gets the handle of a direct tool.
7. **Where a bootstrap stores its values, and its bodies** (M4-6). This is a reading of Subagents §5.2 and Runtime §7.5, following note rule 39.

## Statements with no keyword, found while reading

Each one goes into `requirements.extra.json` with the pull request that covers it.

- **M4-3.**
  - Endpoints §2: static routes beat dynamic ones, and dynamic routes beat catch-alls. `[name]` captures one segment, and `[*]` captures zero or more, with their `/`. `index.ts` maps to the directory path. Packed endpoints share the local route namespace.
  - Endpoints §4: an endpoint with no declared access level is `authenticated`.
  - Endpoints §5: `state.execution` is always `null` in an endpoint.
  - Packaging, "Packed Thread Endpoints": packed endpoints are exported under `threadEndpoints` with keys like `status.get`.
- **M4-4.**
  - Threads §4.1: `scheduleEffect` returns a UUID, and `delay` defaults to 0.
  - Threads §4.2: the fields of the `ScheduledEffect` record.
  - Threads §4: an effect runs with its own `ThreadState`.
  - Effects §3: an effect may run after the invoking conversation has completed.
- **M4-5.**
  - Decisions §1: `decide(state, options)` equals `state.decide(options)`.
  - Decisions §4.1: a boolean answer's `probability` is P(true), and probabilities and confidence lie in [0, 1].

## Closing M4

A cleanup pull request takes the follow-up items worth doing (rule 4). These are M3b items 1 to 8, which carry into M4, and whatever M4's reviews add. M4-1 closes items 9 and 10. The close updates `docs/plans/milestones.md` and adds M4's cost to `docs/plans/history.md`.
