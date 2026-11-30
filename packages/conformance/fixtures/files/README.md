# files fixture

The live lanes of M3a-1 in `docs/plans/m3a-thread-files.md` drive this project with `spindle run assistant -m go --dir packages/conformance/fixtures/files --script packages/conformance/fixtures/files/scripts/<tool>.json --db <file>`. `SPINDLE_TEST_BASE_URL` must be set to any URL, because `--script` answers in place of the provider.

| Script | Lane | Pass when the tool result shows |
|---|---|---|
| `write_read.json` | 1 | On trunk, the "It arrives with M3" refusal. On the head, a record for `/notes/a.txt` with `size` 5 and `storage` `sqlite`, and the text `hello`. |
| `move_subtree.json` | 6 | `entries` `["b","d.txt"]`, `statName` `z`, `oldRoot` `null`, and `nested` `c`. |
| `path_escapes.json` | 7 | No value `ACCEPTED`. Each value names its path rule. Only `/notes` is left in `files`. |
| `stream_replace.json` | 9 | `seen` holds indexes 0 and 1 with `totalChunks` 5, and `third` says the path changed while it was being read. |
| `search_tree.json` | 10 | The result below. |
| `oversized_write.json` | Storage rule 1 | Driven by `packages/runtime/scripts/oversized-write-probe.ts`, which sets `SPINDLE_OVERSIZED_INPUT`. The 256 MiB refusal, `growthKiB` under 131072, and `file` `null`. |

The expected `search_tree` result, on Node and on Bun:

```json
{
  "find": { "paths": ["/conf/.hidden.json", "/conf/app.json", "/top.json"] },
  "grep": [
    { "path": "/conf/app.json", "matches": [{ "line": 1, "content": "{\"level\":\"error\"}" }] },
    { "path": "/logs/run.log", "matches": [{ "line": 2, "content": "err one" }, { "line": 4, "content": "error two" }] }
  ],
  "stats": { "fileCount": 5, "directoryCount": 2, "totalSize": 59 }
}
```

`/logs/blob.bin` starts with bytes that are not UTF-8, so `grepFiles` skips it even though it holds `err`.

## M3a-2 lanes

The live lanes of M3a-2 run `spindle run <agent> -m go --dir packages/conformance/fixtures/files --script packages/conformance/fixtures/files/scripts/<script>.json --db <file>` and read the database with `node:sqlite` read-only. `new_attachment` returns a 2 MiB `chart.png`, or `SPINDLE_ATTACHMENT_MIB` MiB, and its result text holds the sha256 of the bytes.

| Agent | Script | Lane | Pass when |
|---|---|---|---|
| `assistant` | `new_attachment.json` | 1, 2 | The result's reference is `/attachments/<uuid>`, `chart.png`, `image/png`, size 2097152, and its file reads back with the sha256 in the result text. |
| `dropping` | `new_attachment.json` | 3 | The result has no attachment and `files` has no row under `/attachments`. |
| `rewriting` | `new_attachment.json` | 4 | The reference has size 2097152 and the name `renamed.png`. |
| `assistant` | `bad_base64.json` | 5 | The result is an error that names `bad.png`, and no file row exists. |
| `assistant` | `attachments_is_file.json` | 6 | The second result is an error without files that names `/attachments`, and the run takes its third step. |
| `assistant` | `queue_file.json` | 7 | The queue payload held a reference and no base64, and the delivered message's file reads `hello`. |
| `assistant` | `secret_name.json` | 8 | With `FILE_SECRET` set, both references are named `[redacted].txt` and no column of `messages`, `files`, or `queue` holds the secret. |
| `triage` | `handoff_missing.json` | 9 | The handoff call is an error that names `/attachments/missing.png`, and `threads.agent_id` stays `triage`. |

Lane 10 is `store-probe files-kill-mid-result --rounds <n>`, on a database that `store-probe files-write` seeded first.
