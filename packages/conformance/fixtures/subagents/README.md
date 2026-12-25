# Subagents fixture

Run a script with `spindle run lead -m go --dir packages/conformance/fixtures/subagents --script <file>`. Each model has its own responses.

| Script | Behavior |
| --- | --- |
| `scripts/01-spawn.json` | Spawn the researcher |
| `scripts/02-message-list.json` | Message by reference and list |
| `scripts/09-takeover.json` | Answer for a tree that another process left behind |
| `scripts/m3b2-08-wake-parent.json` | Close a child from a second process, which wakes its parent |
| `scripts/m3b2-10-kill-mid-close.json` | Hold the lead for `store-probe close-hold` |

The children property is a snapshot per handle. Obtain a new handle to observe later creations.

## Blocking children

| Relationship | Script or behavior |
| --- | --- |
| `lead.reviewer` | A blocking singleton. Pass `arguments.topic` and script `reviewer` to call `finish`. |
| `lead.approver` | Script a question, then `finish`. Side B answers the question. |
| `lead.signer` | The initial user message parks for human side A. Script `finish` as the first model response after the signature. |
| `lead.clerk` | The handler asks for approval and returns the human's answer. |
| `lead.planner` | The handler creates a nonblocking researcher. Its implicit result closes the planner session. This forms the three-level cascade tree. |
| `lead.broken_wait` | Blocking alias of `broken`, whose creation hook fails before dequeue. |

## Files

| Relationship | Files |
| --- | --- |
| `lead.researcher` | Pass paths from the lead in `arguments.files` alongside `topic`. The researcher's first message carries the copies. |
| `lead.reviewer` | Close the blocking call with `finish({ result, files })` to return the reviewer's files. |
| `lead.keeper` | The creation hook writes `/report-keeper-token-5d2f9e81.txt` with the child's token in the name, MIME type and metadata. Pass this path in `finish.files` to inspect display redaction in the parent. |

## Scoped environment values

| Relationship | Observable behavior |
| --- | --- |
| `lead.work_notes` | Transfers `WORK_ID`. The notes prompt names this text variable, so a child with a transferred value refuses interpolation. The `read_work_id` tool declares it scoped. |
| `lead.home_notes` | Transfers `HOME_ID` to a separate notes instance. |
| `hub.hub_branch` | Immediately creates a branch with the name from `LABEL` and the description from `ABOUT`. A transferred `NEST` enables its immediate leaf. |
| `hub.sibling` | Immediately creates a second leaf in the same sibling group. |

Inspect `starts` and `children_at_start` in each hub thread's KV after the tree settles.

## Parent hooks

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
