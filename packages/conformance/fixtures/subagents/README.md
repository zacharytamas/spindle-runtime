# Subagent lanes

Run these scripts with `spindle run lead -m go --dir packages/conformance/fixtures/subagents --script <file>`. Each model has its own responses. For multi-command lanes, reuse the database with `--db`.

| Lane | Script | Behavior |
| --- | --- | --- |
| 1 | `scripts/01-spawn.json` | Spawn researcher |
| 2 | `scripts/02-message-list.json` | Message by reference and list |
| 3 | `scripts/03-refusals.json` | Sibling cap and invalid input. Run it with `WORK_ID=demo`, because `work_notes` transfers `WORK_ID`. |
| 4 | `scripts/04-wait.json` | Wait for the slow child |
| 5 | `scripts/05-arguments.json` | Creation arguments on both prompt sides |
| 6 | `scripts/06-visibility.json` | Model visibility |
| 7 | `scripts/07-relayed.json` | Relayed handle calls |
| 8 | `scripts/08-sessions.json` | Park for a human answer |
| 9 | `scripts/09-takeover.json` | Open the surviving tree after the probe exits |
| 10 | `scripts/10-subtree.json` | Create siblings for cross-process sends |

The children property is a snapshot per handle. Obtain a new handle to observe later creations.

The two-sided researcher has no matching human side for a handoff under Agents §5. Lane 5 uses its asker child for the handoff. Its researcher exercises interpolation on both prompt sides.

For lane 7, reopen the lead with `spindle send <lead-id> -m 'check expired relay'` using the same database and directory and the lane 9 reply script. The parent queues a message through its child handle while its hook is active and keeps the handle. Its next hook attempts a late `setValue` through the kept handle. Inspect the child's history for `admitted before hook expiry` and its key-value store for the absence of `expired_write`. A handle on another thread refuses `invokeTool`, `injectMessage`, `updateMessage`, `deleteMessage`, `setEnv`, every file write, and `runAgent` with `relayed_handle_unsupported`, so the `tree` tool's `inject` action shows that refusal.

## M3b-2 lanes

| Lane | Script | Exercise |
| --- | --- | --- |
| 1 | [m3b2-01-result.json](scripts/m3b2-01-result.json) | Compare the same close at trunk and head. |
| 2 | [m3b2-02-perspective.json](scripts/m3b2-02-perspective.json) | Run both lead and relay. |
| 3 | [m3b2-03-explicit.json](scripts/m3b2-03-explicit.json) | Let the lead settle, then close its explicit child. |
| 4 | [m3b2-04-close-rows.json](scripts/m3b2-04-close-rows.json) | Compare the parent entries, then send broken another message. |
| 5 | [m3b2-05-notify.json](scripts/m3b2-05-notify.json) | Read the child notification after both child calls and the root call. |
| 6 | [m3b2-06-status.json](scripts/m3b2-06-status.json) | Read the label during the first run, after a failure, and after session renewal. |
| 7 | [m3b2-07-options.json](scripts/m3b2-07-options.json) | Compare explicit and implicit delivery and labels. |
| 8 | [m3b2-08-wake-parent.json](scripts/m3b2-08-wake-parent.json) | Seed and exit, then send finish from a second process. Repeat with a terminated parent. |
| 9 | [m3b2-09-secrets.json](scripts/m3b2-09-secrets.json) | Close with a secret in the result, then in the error. Inspect all parent columns. |
| 10 | [m3b2-10-kill-mid-close.json](scripts/m3b2-10-kill-mid-close.json) | Hold the lead for the close-hold store probe. |

Each `spindle send` starts its script at response one. For lanes 3, 6, 8, and 9, run the lane's seed script once with a fresh file database. Set `db` to that file's path and `child` to the created child's reference. From the repository root, this shell function selects one response for the child and gives the lead the script's ordinary text reply.

```sh
defs=packages/conformance/fixtures/subagents
follow_up() {
  jq --arg model "$2" --argjson index "$3" \
    '.byModel = {($model): {responses: [.byModel[$model].responses[$index]]}}' \
    "$defs/scripts/$1" > "$db.follow-up.json" &&
  spindle send "$child" -m "$4" --db "$db" --dir "$defs" --script "$db.follow-up.json"
}
```

- Lane 3. After the seed command exits, record the lead's messages and run timestamp, run `follow_up m3b2-03-explicit.json auditor 1 finish`, and compare the lead with that snapshot.
- Lane 4. To retry the broken child, send it a message with `09-takeover.json` so a woken lead replies without creating the children again.
- Lane 6. Before the seed command, set `SPINDLE_GATE_DIR` to a fresh directory and export it. When `tool-entered-label-visible` appears there, run `queue-probe subagents --thread <lead-id> --db <file> --dir <defs>` in another terminal while the child is running. Touch `release-label-visible` in the gate directory and let the seed command exit. Run `follow_up m3b2-06-status.json finisher 3 fail` and read the registry again. The child send reports the scripted failure. Then run `follow_up m3b2-06-status.json finisher 4 again` and read the registry a third time.
- Lane 7. Read the lead's registry after the seed command exits to observe the committed labels of both children.
- Lane 8. Run `follow_up m3b2-01-result.json finisher 0 finish`. For the terminated-parent case, seed another database, terminate its lead with `queue-probe terminate`, and repeat the follow-up for its child.
- Lane 9. Run `follow_up m3b2-09-secrets.json keeper 2 fail` to exercise the provider error after the first session's bound result.

## M3b-3

| Relationship | Script or behavior |
| --- | --- |
| `lead.reviewer`, `relay.reviewer` | A blocking singleton. Pass `arguments.topic` and script `reviewer` to call `finish`. Send `review twice` to `relay` for concurrent calls. |
| `lead.approver` | Script a question, then `finish`. Side B answers the question. |
| `lead.signer` | The initial user message parks for human side A. Script `finish` as the first model response after the signature. |
| `lead.clerk` | The handler asks for approval and returns the human's answer. |
| `lead.planner` | The handler creates a nonblocking researcher. Its implicit result closes the planner session. This forms the three-level cascade tree. |
| `lead.step_limited` | Script a repeating `noop` to reach the runtime step cap. The open session stalls at `max_total_steps`. |
| `lead.turn_limited` | Blocking alias of `drafter`. Its first completed turn reaches the session limit. |
| `lead.broken_wait` | Blocking alias of `broken`, whose creation hook fails before dequeue. |
| `lead.pauser` | Script `pauser` with one text response, then `finish`. A continuation wakes the singleton. |

## M3b-4a

| Relationship | Files |
| --- | --- |
| `lead.researcher` | Pass paths from the lead in `arguments.files` alongside `topic`. The researcher's first message carries the copies. |
| `lead.reviewer` | Close the blocking call with `finish({ result, files })` to return the reviewer's files. |
| `lead.keeper` | The creation hook writes `/report-keeper-token-5d2f9e81.txt` with the child's token in the name, MIME type and metadata. Pass this path in `finish.files` to inspect display redaction in the parent. |

## M3b-4b

| Relationship | Observable behavior |
| --- | --- |
| `lead.work_notes` | Transfers `WORK_ID`. The notes prompt names this text variable, so a child with a transferred value refuses interpolation. The `read_work_id` tool declares it scoped. |
| `lead.home_notes` | Transfers `HOME_ID` to a separate notes instance. |
| `hub.hub_branch` | Immediately creates a branch with the name from `LABEL` and the description from `ABOUT`. A transferred `NEST` enables its immediate leaf. |
| `hub.sibling` | Immediately creates a second leaf in the same sibling group. |

Inspect `starts` and `children_at_start` in each hub thread's KV after the tree settles.

## M3b-5

Read the ordered `{ id, position, source }` entries in the owning thread's `parent_hook_trace` KV after creation or a send.

| Source | Observable behavior |
| --- | --- |
| `lead.gate`, `lead.second_gate` | Two aliases of the packed gate. Each records a birth hook and three message hooks, with explicit before/after stages and one default stage. |
| `lead` | Its own message and birth hooks record the base position between child stages. |
| `lead.helper`, `lead.watcher` | The unpacked helper records while `HELPER_ON` is enabled. The hidden watcher records with its flag-independent relationship. |
| `lead` prompt tool `route` | The handoff records on the source prompt even before it is invoked. |
| `watcher.leaf_marker` | The grandchild records on the watcher. |
| `../subagents-parent-hooks-load-failure` | Resume an existing lead or uninitialized watcher against this directory to exercise a packed requirement whose loader throws. |
| `../subagents-parent-hooks-package-import` | Create `lead` against this directory. Its `gate` relationship names an entry agent of a package whose module throws on import, so creation is refused. |
