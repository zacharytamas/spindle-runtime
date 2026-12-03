# Deferred subagent options

Run `spindle run holder -m go --dir packages/conformance/fixtures/subagents-deferred --script <dir>/scripts/03-deferred.json`
to exercise the deferred create. Run `spindle run spawner -m go --dir packages/conformance/fixtures/subagents-deferred`
to exercise the deferred immediate relationship.

| Definition | Option | Refused until |
| --- | --- | --- |
| `holder` relationship `transfer` | `scopedEnv: ['X']` | M3b-4b |
| `spawner` | an `immediate` relationship | M3b-4b |
