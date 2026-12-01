# Deferred subagent options

Lane 3 of M3b-1 uses this fixture. Each relationship of `holder` declares one option that a later pull request builds,
and `spawner` declares an immediate relationship. M3b-1 refuses each with an error that names the pull request that
builds it (design note rule 20), and writes no `threads`, `subagents`, or `queue` row.

Run `spindle run holder -m go --dir packages/conformance/fixtures/subagents-deferred --script <dir>/scripts/03-deferred.json`
for the four refused calls, and `spindle run spawner -m go --dir packages/conformance/fixtures/subagents-deferred` for the
refused creation.

## M3b-1

| Definition | Option | Refused until |
| --- | --- | --- |
| `holder` relationship `block` | `blocking: true` | M3b-3 |
| `holder` relationship `transfer` | `scopedEnv: ['X']` | M3b-4 |
| `holder` relationship `files` | `initAttachmentsProperty` | M3b-4 |
| `holder` relationship `worker`, `subagent_message` | a non-empty `attachments` | M3b-4 |
| `spawner` | an `immediate` relationship | M3b-4 |
