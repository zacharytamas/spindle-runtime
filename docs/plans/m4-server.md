# A server (M4) plan

**Not started.** M4 ends version 1. `docs/design/server.md` holds the rules, and "note rule N" below is its rule N. `docs/plans/milestones.md` says where the work stands. Revised on 2026-12-05 after GPT-6.2 Astra's design review (`docs/plans/trail/reviews/m4-design.md`). The note fixes the rules that several pull requests share. Each pull request below lists the review defects that its brief still owes, with the hazard each one names.

M4 splits into seven pull requests, run in order, each from `main` after the one before it lands (rule 3). Each changes behavior a user can see, so each takes a behavior audit. M4-1 fixes how configuration is read before anything reads more of it. M4-2 fixes the on-disk format of environment values before anything else writes them. M4-3a makes queued work outlive the process that admitted it, which a server and a CLI command sharing one file need.

| PR | What it builds | Needs | Ledger ids |
|---|---|---|---|
| M4-1 | Configuration read once, and no package code under the writer lock | | none |
| M4-2 | Encryption at rest | M4-1 | 3 |
| M4-3a | Work that outlives its process | M4-2 | none |
| M4-3b | The server, keys, and thread endpoints | M4-3a | 15 |
| M4-4 | Scheduled effects | M4-3b | 11 |
| M4-5 | `decide()` | M4-1 | 16 |
| M4-6 | Scoped-variable bootstrap | M4-3b | 5 |

The 50 ids add up to the 39 planned, 8 partial, and 3 deferred entries that the ledger tags M4. M4-5 may run beside another pull request once M4-1 lands, while rule 3 allows it.

## How each pull request runs

- **The brief.** One page in `docs/plans/briefs/m4-<n>.md`: the note rules it builds, the modules below, the failure modes below, the defects it owes with a failing test for each, and a cap of 60 lines per function (rule 1). It carries the clean-room, Effect v4, platform-folder, and import rules of `CLAUDE.md`. No new responsibility goes into `execution/thread-state.ts` or `execution/assemble.ts` beyond wiring a member.
- **Tests first.** GPT-6.2 Astra writes the failing scenarios from the spec text and the note, and Claude Opus 5.5 builds (rule 5). In Claude Code, Astra is reached through T3's `delegate_task`. A review that runs on the session model instead is not cross-family, and the pull request body says so.
- **Review.** A behavior audit for every pull request. Findings block only under rule 4. At most two fix rounds.
- **Checks.** One test file while iterating. The full check runs once at the end, on Node and on Bun (rule 7). Each pull request sets its ledger entries and its `DIVERGENCES.md` entries, and adds the statements that carry no keyword (listed below) to `requirements.extra.json`.
- **Performance** is reported and not gated (rule 6). One guard applies: the control poll's cost must not grow with the number of threads or the length of one (note rule 22).

## M4-1. Configuration read once

- **Scope.** Note rules 26 to 30. The private record of runtime settings, and the provider every other reader gets. The startup snapshot of every name-shaped string, with its three answers. The facts of every identity the registry allows, computed at startup outside SQLite. A synchronous in-transaction lookup that reads facts, the snapshot, and rows, and records a miss. `env` and `instanceEnv` read a snapshot name from the snapshot and any other name live. It closes follow-up items 9 and 10.
- **Deletes.** `DeclarationsPending`, `RETRIES`, `exhausted`, and the waiting branch of `derivedNow`, only when note rule 30's four witnesses pass. Otherwise the brief names the path that still waits, and the retry stays.
- **Ledger.** None. Every existing test passes, except those that assert `DeclarationsPending`, which become witnesses that the same calls commit. The test in `thread-state.test.ts` that resolves `SPINDLE_PRESENT`, rejects `SPINDLE_UNREADABLE`, and resolves `SPINDLE_ABSENT` to `undefined` passes unchanged. New tests: note rule 30's four witnesses; `instanceEnv('SPINDLE_ENCRYPTION_KEY')` returns `undefined` while the key is set; a value changed in the live provider after startup is not seen; user code reads an undeclared name live; and the test layer fails on any recorded miss.
- **Modules.** A new `execution/config-snapshot.ts` and a new `execution/definition-facts.ts`, plus `execution/call-context.ts`, `execution/env.ts`, `execution/scoped-env.ts`, `execution/registry-secrets.ts`, `execution/immediate.ts`, `execution/prepare-sides.ts`, `execution/subagents.ts`, `execution/relayed-code.ts`, `providers/config.ts`, `store/model.ts`, and `cli/shared.ts`.
- **Failure modes.** A create reads a name that only an immediate relationship's `optional`, `nameEnv`, or `descriptionEnv` holds (defect 1). `independentOf` learns registry secrets inside the create's transaction, which runs `prepareSides` and a package's Zod default factory under the lock. A best-effort path such as `Effect.ignoreCause` swallows the miss defect. A synchronous factory is slow. The first transaction after a cold start needs an identity no earlier read computed. A handoff changes a thread's identity between the gate and the commit. An unreadable instance value reads as absent instead of rejecting (defect 2).

## M4-2. Encryption at rest

- **Scope.** Note rules 31 to 35. `seal`, `open`, and `keyId` over `node:crypto` in the platform module. The strict key decode from `SPINDLE_ENCRYPTION_KEY` or `SPINDLE_ENCRYPTION_KEY_FILE`. One codec in a new `store/sealed.ts`, used by every write and every row decoder. The move of the migration record to `spindle_migrations`. Migration `0017_sealed_env`, which renames the column, seals every row, and writes `binding`. The key-id check before and after migrating, for every command that opens a file database. A random key for `:memory:`.
- **Ledger.** `specification:threads:274ed7a7`, `specification:tools:462ec47b`, and `infrastructure:runtime:021cec7c` become covered. It removes the bullet "Thread environment values persist in plain text" from `DIVERGENCES.md`.
- **Modules.** `platform/Platform.ts`, `platform/node.ts`, `platform/bun.ts`, `store/sealed.ts`, `store/ThreadStore.ts`, `store/SubagentStore.ts`, `store/RunStore.ts` (recovery reads), `store/model.ts`, `store/database.ts`, `store/sqlite.ts`, `store/migrations/0017_sealed_env.ts`, and `cli/shared.ts`.
- **Failure modes.** A test stands in for a pre-M4 CLI with the old migration table and the old `thread_env` statements. It must fail to open a sealed file, and one opened before activation must fail its next environment statement. Two first opens with different keys race, and exactly one wins. Rows compared across threads and names, and raw rows after a `setEnv` fan-out and a transfer, each hold a distinct nonce and open only in place. A truncated tag, a malformed envelope, text that starts with `v1.` but does not authenticate, and a wrong key each give a typed error. A wrong key leaves the schema and every run's disposition as they were. Recovery without a key, which needs classified rows, refuses before it writes. A secret check (`refuseHeld`, `classifiedAt`) compares ciphertext instead of plaintext. Node and Bun each open what the other sealed. An error message holds the key or a value.

## M4-3a. Work that outlives its process

- **Scope.** Note rules 22 to 24. `wake` on every admission from outside its target's flow. Partial indexes over pending woken entries and uninitialized children, and the read of every start obligation in a database, which `serve` uses in M4-3b. The tree's durable hold, set by the first Ctrl-C and cleared by a human send. `binding.project_root` and its check. Tree settings stored on the root and read by every claim. A `--script` tree claimed only by its own process. Truthful stop messages.
- **Ledger.** None. Migration `0018_durable_work`.
- **Modules.** `store/database.ts` (`startObligation`), `store/RunStore.ts`, `store/ThreadStore.ts`, `store/migrations/0018_durable_work.ts`, `execution/ThreadSupervisor.ts` (`treeSettings` and the stop), `cli/shared.ts`, and the `run`, `send`, and `chat` commands.
- **Failure modes.** An endpoint-like external admission commits behind a foreign holder, and the holder dies before it takes the entry: exactly one successor runs it (defect 11). A flow's own `queueMessage` at the step cap still parks. A provider outage fails each woken entry in turn and does not loop. Two real processes with different projects share one file, and the second refuses. Two processes with different tree settings claim children of one tree, and both use the root's. A tree stopped with Ctrl-C in one process is not started by another (defect 12). A query plan over 10,000 idle threads uses the partial indexes.

## M4-3b. The server, keys, and thread endpoints

- **Scope.** Note rules 1 to 10, 12 to 14, 16 to 21, and 25, and rule 22's scan from `serve`. `spindle serve`, plus `spindle key add` and `spindle key revoke`. `HttpServerLive` in the platform module. The request order, the path grammar and route keys, bounded intake, the request's owner scope, the caller resolver and policy, endpoint and controller loading from `agents/api/` and packed `threadEndpoints`, the error bodies, rule 13's projection, and `publicMessages`. Migration `0020_api_keys`, after M4-5 took `0019_env_origin`. Rules 11 and 15 are M5's, and M5 tests them.
- **Owed from M4-3a.** A claim by another process redacts only with what it can rebuild, so a value that only the sending command's printing set classified can be stored in plain text when a server claims a CLI's work. Store the classifications that outstanding work needs, sealed, when it is admitted, and merge them before the claimant starts its run (follow-up items 10 and 16, and 11 for `serve`'s own flags).
- **Ledger.** Planned: `distribution:packaging:d00eb5d2`, `specification:threads/endpoints:565fde58`, `specification:threads/endpoints:da04df66`, `specification:threads/endpoints:06a36156`, `specification:threads/endpoints:261291fb`, `specification:threads/endpoints:51c47124`, `specification:threads/endpoints:a89e68dd`, `specification:threads/endpoints:8f757f62`, `specification:threads/endpoints:a9652b83`, `specification:threads/endpoints:0e60eb84`, and `specification:threads:b83b63ca`. Partial: `infrastructure:runtime:70e01371`, `specification:threads:b680018e`, `specification:threads:09150a13`, and `specification:threads:a6a82eec`.
- **Modules.** A new `src/server/` folder (`serve.ts`, `routes.ts`, `match.ts`, `auth.ts`, `request.ts` for intake and the owner scope, `endpoint.ts`, and `controller.ts`), a new `execution/projection.ts`, `src/index.ts` (`publicMessages`), `cli/serve.ts`, `cli/key.ts`, `cli/main.ts`, `platform/node.ts`, `platform/bun.ts`, `platform/Platform.ts`, `registry/definition.ts`, `registry/load-directory.ts`, `registry/load-packages.ts`, `registry/validate.ts`, and `execution/ThreadSupervisor.ts` (the scan, the scope, and the bounded maps only).
- **Failure modes.** A handler that writes without reading its body gets a body over the cap, with and without `Content-Length`, and must not run (defect 4). A delayed write and an already-admitted write after a disconnect, on both platforms, must not commit, and a promise that settles after its scope closed must not surface (defect 5). `%2F`, `%5C`, `..`, `%2e%2e`, `\`, an empty segment, and a trailing slash each reach the right route or 400. `[id].ts` beside `[name].ts`, and `foo.ts` beside `foo/index.ts`, are definition issues. A catch-all keeps its other paths beside a runtime route. Nested directory indexes and the root trailing slash route as Endpoints §2 says (defect 6). A packed `Controller` loads, and each return form converts (defect 7). The spec's export example returns canonical bytes, `publicMessages` returns the projection, and a package error response passes unchanged (defect 8). A denying policy fixture gets 403. An anonymous request for a missing thread on an `authenticated` route gets 401. A revoked key fails its next request. A poll scans every thread. A settled thread leaves an entry in a supervisor map.
- **Live lane.** Boot `spindle serve` on Node and on Bun against a fixture project. Add a key, call an `authenticated` endpoint and a `public` one with and without the key, revoke the key, and read the statuses.

## M4-4. Scheduled effects

- **Scope.** Note rules 36 to 40. Migration `0022_effects`, after M4-3b took `0021_classified`. `scheduleEffect`, `getScheduledEffects`, and `removeScheduledEffect`. The control poll's direct claim of a due effect, an effect variant of `directExecution`, settlement, recovery, the terminate cascade, the CLI quiet check, and the reason `effect`. A per-name `--tool-timeout` names an effect by its qualified name.
- **Owed to the brief, with its failing tests.**
  - Defect 13: a row loses which effect passed the visibility check, and arguments can change between validation and insert. The brief settles the stored target, an immutable argument snapshot taken before the first suspension, the crossing check at commit, and what happens when the target is gone or its schema changed.
  - Defect 14: a claimed effect has no disposition when its run ends before the handler, by orderly exit, by initialization failure, by force recovery, or by orphan settlement. The brief puts the effect id and flow into the fenced settlement, so no stale flow settles a replacement's row.
- **Ledger.** Planned: `specification:effects:65e76fed`, `specification:effects:dcb27a3b`, `specification:effects:34bb2d17`, `specification:effects:90890926`, `specification:effects:d9d74d81`, `specification:effects:b0cdd3c5`, and `infrastructure:runtime:670aa282`. Partial: `infrastructure:runtime:cca93b6d`, `specification:handlers:54c3a9d8`, `specification:handlers:16efc360`, and `specification:threads:a22d57c1`. `specification:handlers:54c3a9d8` stays partial with milestone `none`, because the spec gives no declarative schedule to check at definition time (proposed entry 1). `specification:threads:a22d57c1` stays partial with M7. `specification:effects:b0cdd3c5` asks handlers to be idempotent. A forced replay proves only that the runtime replays, so the audit decides between partial and not testable.
- **Modules.** A new `execution/effects.ts` and a new `store/effects.ts`, plus `execution/direct.ts`, `execution/ThreadSupervisor.ts` (the poll hook and the quiet check), `store/RunStore.ts` (claim, settle, recovery, and terminate), `store/sqlite.ts`, and `execution/thread-state.ts` (three members).
- **Failure modes.** Two processes claim one due effect. A removal races the claim. An effect becomes due on a terminated or held thread. The arguments hold a known secret. The effect's own `queueMessage` must start the thread after the direct run. A run lost after the external action and before its receipt runs again. A CLI observes a quiet tree just before an effect falls due.

## M4-5. `decide()`

- **Scope.** Note rules 41 to 43. `decide` on every handle, the factory resolved directly with its slots read live, the `kind` check, the request screen, the joined signal, discarding a late result, and the result returned unchanged. It adds a scripted decision provider to `packages/conformance/src`.
- **Owed to the brief, with its failing tests.**
  - Defect 15: reusing the model resolver ignores a thread's key, and a thread-first lookup can pair a thread's destination with an inherited credential. The brief tracks which scope each destination and credential slot came from and fails closed on a mismatch.
  - Defect 16: a secret in a JSON key passes a screen of string leaves, and a provider can return one in `metadata` or a legend. The brief settles the key screen, the refusal for a secret identifier or a key collision, and the receipt screen for metadata, legends, and errors on a relayed handle.
- **Ledger.** `infrastructure:runtime:e4001a8f`, `specification:threads/decisions:19102d02`, `specification:threads/decisions:1d4a469a`, `specification:threads/decisions:826e27a3`, `specification:threads/decisions:d6a8fa2c`, `specification:threads/decisions:b696acd6`, `specification:threads/decisions:13a1205f`, `specification:threads/decisions:3ed91480`, `specification:threads/decisions:25faa539`, `specification:threads/decisions:9e8b1434`, `specification:threads/decisions:1932833d`, `specification:threads/decisions:261d6711`, and `specification:threads/decisions:fb332b10`. Under note decision 5, no entry claims a provider's duty. `specification:threads/decisions:101d5668` becomes not testable. `specification:threads/decisions:c9e5fbf1` and `specification:threads/decisions:7957b9cc` become partial with milestone `none`: the fixture tests that the runtime passes a complete distribution, a legend, and a fractional score through unchanged, and the reason names the rest as the provider's.
- **Modules.** A new `execution/decide.ts`, `execution/thread-state.ts` (one member), and `packages/conformance/src`.
- **Failure modes.** A provider's error holds a secret. Probabilities that do not sum to 1 must come back unchanged. The caller's signal aborts, or the handle expires, mid-call, and the provider ignores the signal. The factory is a model provider with no `kind`. Two threads with different keys call one factory. A destination override has only an inherited credential.

## M4-6. Scoped-variable bootstrap

- **Scope.** Note rules 44 to 46. Migration `0023_env_requests`. The refused create writes a request. GET and POST at `variables/{requestId}`. POST boots the child. The default changed from the first draft: values no longer go to the parent through `setEnv`, and the create is no longer a queued tool.
- **Owed to the brief, with its failing tests.**
  - Defect 17: a parent and relationship do not identify one create, and the refusal happens before the child's arguments and attachments are checked. The brief binds a request to one logical create, its side, entry, target, and graph, and settles the stored input apart from validated arguments.
  - Defect 18: a queued parent tool can fail after a 202. The brief rechecks the request inside one transaction that creates the child, writes its start obligation, and consumes the request, and runs hooks and a blocking wait after commit. If an immediate boot cannot be had, it records the divergence and keeps the boot statements partial.
  - Defect 19: parent `setEnv` puts the credential in sibling scopes, and a request on a long-lived parent never ends. The brief overlays request-scoped sealed values on the exact transfer, and settles an expiry that survives a restart and ends on handoff, replacement, completion, and termination.
- **Ledger.** `infrastructure:runtime:875c2e22`, `infrastructure:runtime:100eb1d6`, `infrastructure:runtime:c36ba9d1`, `specification:subagents:c300b4f1`, and `specification:subagents:1c066041`. It removes the section "subagent_env_required has no bootstrap request id" from `DIVERGENCES.md`.
- **Modules.** `execution/scoped-env.ts`, `execution/subagents.ts` (the refusal path only), a new `server/bootstrap.ts`, `store/SubagentStore.ts`, and `store/migrations/0023_env_requests.ts`.
- **Failure modes.** A running parent, two POSTs, a rollback, and process death at each boundary. A value appears in an error body or a log line. A name outside `required` is stored. The parent is terminated between GET and POST. An immediate grandchild's missing name belongs to a deeper edge.

## Proposed `DIVERGENCES.md` entries

Each pull request adds its own entries. None is added now.

1. **An effect schedule is checked at the call** (M4-4). Handlers §2, `specification:handlers:54c3a9d8`, asks for the check at definition time. No definition declares an effect schedule, so `scheduleEffect` refuses a name that resolves to no effect when it is called, and the entry stays partial.
2. **A packed `Controller`'s bindings and return conversion** (M4-3b). Packaging admits `MarkedThreadEndpoint | Controller`, and the package leaves a controller's `env` and its return conversion to the runtime. This is a reading, following note rule 19.
3. **Endpoint files live under `agents/api/`** (M4-3b). This is a reading, because the spec names no directory and Examples §9 uses `agents/api/`.
4. **Incoming paths are parsed before routing** (M4-3b). Endpoints §2 does not say how a request path is decoded. Spindle resolves dot segments with the WHATWG URL parse and refuses an encoded separator, following note rule 4.
5. **Runtime routes are exact and win** (M4-3b and M4-6). Client API §2 item 2 (`specification:threads/client-api:d9e56a97`) reserves `messages`, `fs`, `stop`, and `stream`, and not `variables`. Runtime §7.5 puts the bootstrap there. A package route with a runtime route's key is a definition issue, and a catch-all keeps its other paths.
6. **Endpoint authentication statuses** (M4-3b). The Endpoints page names no status for a failed authentication. Spindle answers 401 and 403, after the Client API.
7. **Limits that Spindle sets** (M4-3b). Add the request deadline of 30 seconds (504, or 408 while the body arrives) and the body cap of 16 MiB (413) to the section "Limits that Spindle sets where the spec allows one".
8. **A due effect waits for a running thread** (M4-4). This is a reading of Threads §4 against Runtime §2 (`infrastructure:runtime:cca93b6d`). An effect's `state.execution` is its direct run's.
9. **A decision provider's duties** (M4-5). Spindle ships no decision provider, so the statements that bind provider code are the provider's, and the ledger does not claim them (note rule 43).
10. **Where a bootstrap stores its values, its bodies, and its expiry** (M4-6). This is a reading of Subagents §5.2 and Runtime §7.5, following note rule 46.

## Statements with no keyword, found while reading

Each one goes into `requirements.extra.json` with the pull request that covers it.

- **M4-3b.**
  - Endpoints §2: static routes beat dynamic ones, and dynamic routes beat catch-alls. `[name]` captures one segment, and `[*]` captures zero or more, with their `/`. `index.ts` maps to the directory path. Packed endpoints share the local route namespace.
  - Endpoints §4: an endpoint with no declared access level is `authenticated`.
  - Endpoints §5: `state.execution` is always `null` in an endpoint.
  - Packaging, "Packed Thread Endpoints": packed endpoints are exported under `threadEndpoints` with keys like `status.get`, as a `MarkedThreadEndpoint` or a `Controller`.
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
