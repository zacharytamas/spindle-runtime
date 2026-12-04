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

## M3a-3 lanes

The live lanes of M3a-3 send real requests through `openai-compatible.ts` to `packages/runtime/scripts/recording-endpoint.ts`, which answers from a script and appends each request body to a log as one line of JSON. Start it on the runtime under test, export the URL it prints, and run each agent without `--script`:

```sh
node --conditions=spindle-source packages/runtime/scripts/recording-endpoint.ts \
  --script packages/conformance/fixtures/files/scripts/<script>.json --log <log>
export SPINDLE_TEST_BASE_URL=http://127.0.0.1:<port>/v1
spindle run <agent> -m go --dir packages/conformance/fixtures/files --db <file>
```

Stop the endpoint with SIGINT or SIGTERM after each lane. The endpoint keeps its place in the script across runs, so lane 4 sends its later messages to the same endpoint with `spindle send <thread> -m <text> --dir packages/conformance/fixtures/files --db <file>`. Read the log with a short `node` command that parses each line and prints each message's role and, for an image, its decoded size and sha256, never the base64. The PNG is 70 bytes with sha256 `4ff6ab670a58c14270e034e2090d9a432caa263a14e0a25785386b0c12f880b5`, the value `png_attachment` returns.

| Lane | Agent | Script | Pass when |
|---|---|---|---|
| 1, 2 | `vision` | `png_attachment.json` | The second request has the tool message's text, then a `user` message with the label `[Images from tool call <id> (png_attachment)]` and an `image_url` whose data URL decodes to the PNG's sha256. |
| 3 | `blind` | `png_attachment.json` | No request holds the PNG's base64, and the tool message carries the attachment description. |
| 4 | `vision_recent` | `recent.json` | After two more messages, the latest request holds the tool message's description and no image. |
| 5 | `vision` | `replace.json` | The third request holds the first tool message's description and no image, so neither version's bytes. |
| 6 | `vision` | `siblings.json` | Both tool messages come before the `user` message that holds the image. |
| 7 | `vision` | `error_image.json` | The tool message's content is the error text, and the image follows in a `user` message. |
| 8 | `vision` | `png_attachment.json` | With `--dump-requests`, the dump shows `"data": "<70 bytes>"` and no run of base64 longer than 64 characters. |
| 9 | `vision_pair` | `pair.json` | Side B's request, the third, holds side A's queued message as a `user` message with the image. Side A's request after it, the fourth, holds that message as an `assistant` message with the description. |
| 10 | `blind_prefilter` | `text.json` | With `FILE_SECRET` set, the request holds the PNG's bytes in the hook's image, and its data URL header shows `[redacted]` where the secret was. |

The perf probe runs `step-probe run --fixture files --agent vision_bench --steps 1 --seed <n>`, with and without `--image`. `vision_bench` is `step-loop`'s `bench` on the `vision` model with `includeChat`, so the seeded rows reach selection, and `scripts/bench.json` is a copy of `step-loop`'s.

