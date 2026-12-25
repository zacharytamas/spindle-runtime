# Files fixture

Run a script in this fixture with `spindle run assistant -m go --dir packages/conformance/fixtures/files --script packages/conformance/fixtures/files/scripts/write_read.json --db <file>`. Set `SPINDLE_TEST_BASE_URL` to any URL because `--script` answers in place of the provider. The tool result shows a record for `/notes/a.txt` with `size` 5 and `storage` `sqlite`, and the text `hello`.

| File | Used by |
| --- | --- |
| `scripts/oversized_write.json` | `packages/runtime/scripts/oversized-write-probe.ts`, which sets `SPINDLE_OVERSIZED_INPUT` and checks that a write over 256 MiB is refused without copying it. |
| `scripts/png_attachment.json`, `scripts/error_image.json` | `packages/runtime/test/cli/run.test.ts`, with the `vision` and `vision_error` agents. |
| `scripts/bench.json` | `step-probe run --fixture files --agent vision_bench --steps 1 --seed <n>`, with and without `--image`. `vision_bench` is `step-loop`'s `bench` agent on the `vision` model with `includeChat` enabled, so the seeded rows reach image selection. |
