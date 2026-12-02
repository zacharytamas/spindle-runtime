# Subagent lanes

Run these scripts with `spindle run lead -m go --dir packages/conformance/fixtures/subagents --script <file>`. Each model has its own responses. For multi-command lanes, reuse the database with `--db`.

| Lane | Script | Behavior |
| --- | --- | --- |
| 1 | `scripts/01-spawn.json` | Spawn researcher |
| 2 | `scripts/02-message-list.json` | Message by reference and list |
| 3 | `scripts/03-refusals.json` | Sibling cap and invalid input |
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
