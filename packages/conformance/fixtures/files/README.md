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
