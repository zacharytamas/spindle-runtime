# M3b-4a · Files across threads

**Base.** `main` at `86e8072`.

**Spec.** The spec text is at `~/Development/github.com/standardagents/spec/content/0.2.0`. Read it with `@standardagents/spec` 0.45.13.

**Split.** On 2026-12-04 the operator split M3b-4 into two pull requests, after GPT-6.2 Astra's pre-test pass found seven issues across two areas that don't depend on each other:
- **This one, M3b-4a,** copies files across threads.
- **M3b-4b** (`docs/plans/briefs/m3b-4b.md`) transfers values, propagates `setEnv`, and spawns immediate children. It follows this one.

**Rules this PR builds.**
- From `docs/design/subagents.md`:
  - section 11 (rules 50 to 53);
  - the attachment parts of rules 17, 20, 39 and 43;
  - section 18's M3b-4 paragraph, as it bears on files: inline bytes, metadata sanitized in both directions, and the source tree of a multi-hop handle.
- From `docs/design/thread-files.md`: rules 19 to 25, the contract for a file record.
- From `docs/plans/m3b-subagents.md`, the M3b-4 section's file parts:
  - lanes 1 to 4 and 8;
  - lane 10's `--cut copy`;
  - the copy part of the perf rule.

**Who does what.**
- **Failing tests first:** GPT-6.2 Astra.
- **Build:** Claude Opus 5.5, until they pass.
- **Reading review:** Astra, about 30 minutes, at the code-ready head.

Rule 4 of `docs/plans/milestones.md` decides what blocks.

## Rules every agent follows

These come word for word from M3b-3's brief (`docs/plans/briefs/m3b-3.md`, "Rules every agent follows"):
- clean room, and no Grok;
- Effect v4;
- the platform folder;
- imports;
- the trust boundary;
- structure;
- light checks;
- no process left behind;
- commits.

Two of them matter most here:
- **Hotspots.** Add no new responsibility to `thread-state.ts` or `assemble.ts`. The relayed-message branch at `thread-state.ts:540` moves out into `crossing-files.ts`, and one call is left in its place.
- **No committed artifacts.** Perf, lanes and the review summary go in the PR description (milestones rule 8).

## Files

**Create.**
- `src/store/copies.ts`. This holds the copy SQL:
  - `ensureAttachmentsDir`: makes the `/attachments` directory row if it's missing, and refuses if `/attachments` is a regular file.
  - `copyFile`: one `INSERT … SELECT … WHERE thread_id = <source> AND path = ? [AND content_id = <ref id>]` into the target at `/attachments/<uuid>`. It returns the row, or nothing when the source is missing, is a directory, or no longer holds that version.
- `src/execution/crossing-files.ts`. This holds the one crossing rule:
  - it resolves sources in the writer's tree (D3);
  - it sanitizes display fields (D2);
  - it builds target-local `AttachmentRef`s;
  - it refuses per rule 53, and degrades inside a close (rule 39);
  - it holds the extracted relayed `queueMessage` branch.

**Edit, with thin wiring.**
- Lift the attachment refusals:
  - `relationships.ts:159` (`initAttachmentsProperty`);
  - `subagents.ts:311` (`subagent_message`);
  - `thread-state.ts:579` (relayed `queueMessage`).
- Result attachments travel through the close and the waits (R1):
  - `execution/response.ts`;
  - `store/upward.ts`;
  - `store/waits.ts`;
  - `execution/blocking.ts`;
  - `store/RunStore.ts` (repair and the recovered tool message).
- Copy inside each crossing's transaction:
  - `store/SubagentStore.ts` (create, and create-or-continue);
  - `store/RunStore.ts` (`admit`).
- `scripts/store-probe.ts`: `subagent-kill-mid-copy --cut copy`, and `copy-bench`.
- Fixtures and conformance:
  - the file part of the plan's M3b-4 roster: `initAttachmentsProperty` on `researcher`, a stop tool with `attachmentsProperty`, and the child whose secret is in an attachment;
  - `DIVERGENCES.md`;
  - `requirements*.json`;
  - `ledger.json`.

**Tests.**
- `test/execution/subagent-files.test.ts`.
- `test/store/copies.test.ts`.

## Decisions (two-way doors, recorded in the trail)

- **D1 · No inline bytes across a crossing.** An attachment that crosses must name a path or an `AttachmentRef`.
  - Inline `ToolAttachment` data on a relayed `queueMessage` is refused, with its chain fence intact.
  - A same-thread `queueMessage` keeps the new-file path from rule 23 of `thread-files.md`.
  - A refused item inside a close degrades the delivery (R1). It does not fail the close.
- **D2 · Sanitize before anything is persisted, in both directions.**
  - Fields sanitized:
    - the ref's display `name` and `description`;
    - `metadata`, both keys and nested strings;
    - any failure note.
  - Sets used:
    - going down, the writer's complete live set;
    - going up, the child's live set plus its classified rows at commit (rule 43).
  - The media type goes through `safeMimeType` (`tools.ts:413`).
- **D3 · Three inputs, kept apart.**
  - **Source:** the head of the authority chain, the code making the write. Its tree supplies the bytes, and the version is checked there.
  - **Provenance:** `forwarded_from` or `subagent_id` stays the last hop, as today.
  - **Display redaction:** uses the writer's live set (`Authority.secrets`).

  No redacted spelling ever selects a file.
- **D5 · `subagent_message` takes paths.** The model-facing schema stays `z.array(z.string())`. A versioned `AttachmentRef` crosses through a relayed `queueMessage` or a result attachment. Lane 3's stale-ref case therefore runs through a relayed `queueMessage`. This adjusts the plan.

## Contracts (from Astra's pre-test pass and the probes)

- **R1 · Result attachments survive the close and every wait.**
  - **Carried through:** `sessionStop` and `sessionFail` carry their paths, refs, and invalid items through `UpwardFacts`, all the way to settlement.
  - **Resolved whole:** settlement resolves the whole list before it copies anything.
    - When every item resolves, it writes one parent-local ref per input. The implicit entry and every bound wait reuse that ref, explicit-mode waits included.
    - When any item fails, the close still commits with its outcome, its text, and a sanitized note that names each attachment. Nothing is copied.
  - **Where the refs flow:** through `answerSession`, the snapshot, `blocking.resultOf`, the repair, and the recovered tool-message insert. The atomic acknowledgement of a wait stays as it is.
  - **No recipient:** when no one would receive the attachments (a terminated parent, or explicit mode with no bound wait), nothing is copied.
- **R2 · The source selector is private.**
  - **Create:** the create redacts arguments before it validates the child schema. So the create carries the raw selector apart from the arguments the child sees, and resolves it through the child schema's validated mapping. If the schema changes the value at `initAttachmentsProperty`, the create is refused.
  - **Create-or-continue:** the continuation path does the same.
  - **Commit:** the copy commits inside the crossing's existing first and last fences.
- **R3 · The file-record contract.**
  - **The row:** each copy is exactly one regular-file row. Its `files.name` is the UUID basename (`thread-files.md` rules 4 and 19). Its bytes, `size`, `width` and `height` come from the source row, and its `mime_type` is sanitized.
  - **The ref:** the display name and description stay on the returned ref, sanitized.
  - **The `/attachments` directory:** the first copy into a thread creates its row (R3's `ensureAttachmentsDir`), so a listing shows the file.
  - **The version check:** a single `INSERT … SELECT … AND content_id = ?` both checks the version and copies. Zero rows means a refusal.
  - **Cleanup:** `dropContent`'s global `NOT EXISTS` already keeps content that a copy names. The probe showed it survives both unlink and replace.
- **R4 · Assertions that prove the claims.**
  - **Refusals:** a refusal counts the crossing's side effects (files, directories, admissions, children, waits). A refused model call still stores its own call and error. Otherwise, drive the refusal through direct invocation.
  - **Hops:** every hop uses different bytes at the same path, so that a test can tell which tree supplied the file.
  - **Fences:** an authority that expires at the last fence leaves zero writes.

## Invariants (each needs a test)

1. **One copy rule** (rules 50 to 52). At each of the four crossings:
   - the target gains one regular-file row at `/attachments/<uuid>`;
   - that row has the source's `content_id`, `size` and dimensions, and a sanitized `mime_type` and `metadata`;
   - the returned ref names the target path and carries the sanitized display fields;
   - the bytes read back equal;
   - `file_chunks` gains no row.
2. **Refusal outside a close** (rule 53, D1). Take a batch whose first item is valid and whose later item is a missing path, a directory, a stale ref or inline bytes. The write fails with a sanitized error that names the item, and the crossing commits nothing.
3. **Degradation inside a close** (rule 39, R1).
   - A valid item, then a replaced versioned ref: the close commits and `session_id` clears.
   - The implicit entry and every bound wait keep the outcome, the result text and the note. The parent gains no file.
   - A list that is fully valid reaches a waiting call. It still reaches that call after recovery repairs the call, once the parent dies.
4. **Content outlives its source.** After the source is replaced or deleted, the copy still reads back the original digest. The chunks stay until the last reference to them goes.
5. **Secrets going up** (rule 43, D2). Put a sentinel that only the child knows in the display name, the media type, a metadata key and value, and the ref's description. None of the parent's file, queue, message or wait fields holds it. The media type is `application/octet-stream`. Also exercise the converse relay, parent to child.

**Failure-mode rows from note section 14 that need a test:**
- a result attachment replaced before the close;
- a child's secret in a file name.

## Tests you may change

- **The deferred-options test in `subagent-tools.test.ts`:** retire only its attachment refusals.
- **The "named, not copied" test for rule 39 in `subagent-delivery.test.ts`:** retire it in favour of invariant 3.
- **The relay test in `thread-state-tree.test.ts:131`:** drop its M3b-4 error. Keep its provenance and fence assertions, and update the two ledger references if it is renamed.

## Ledger and divergences

- **Settle** the section 18 M3b-4 statements that rules 50 to 53, and the attachment parts of rules 39 and 43, cover. Leave the rest `planned` for M3b-4b. List both sets in the PR description.
- **Record** D1 and D5 in `DIVERGENCES.md`.

## Probes (done at `d5583827`; numbers go in the PR description)

- **Copy by `content_id`.** A copy takes 0.16 to 0.28 ms whether the file is 1 MiB or 100 MiB, and it writes no chunk. It survives unlink and replace of its source, and leaves no leak once the last copy goes.
- **The walk** belongs to M3b-4b.
