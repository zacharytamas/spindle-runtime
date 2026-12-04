# Thread files and attachments

**Status.** Settled for milestone M3a on 2026-11-29, written from Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` 0.45.13, and Spindle at `d7155ef`. Section 7 separates the operator's decisions from implementation details.

Today a thread has no files. `ThreadState` rejects all fourteen file methods with "It arrives with M3". A tool's new file is dropped with a note. `queueMessage` refuses a new file. `initAttachmentsProperty` synthesizes a reference for a path it does not know. Every attachment reaches the model as a line of text. M3a gives each thread a durable file tree, stores new files from tools and queued messages in it, and sends recent images to a model that accepts them.

## 1. Where files live

Files live in the thread's SQLite database, in two new tables. This settles the first open question in `docs/plans/milestones.md`.

- `files` holds one row per file or directory. Its columns are `thread_id`, `path`, `parent`, `name`, `is_directory`, `mime_type`, `size`, `content_id`, `metadata`, `width`, `height`, `created_at`, and `updated_at`. The key is `(thread_id, path)`. An index on `(thread_id, parent, name)` serves directory listings, and an index on `content_id` serves the content rule below.
- `file_chunks` holds the bytes. Its columns are `content_id`, `idx`, and `data BLOB`, with a unique key on `(content_id, idx)`. A chunk holds 1 MiB, and the last chunk holds the rest.
- Both tables are `STRICT`. `files` is `WITHOUT ROWID`. `file_chunks` keeps its rowid, because SQLite advises `WITHOUT ROWID` only for rows smaller than about a twentieth of a page.
- A path names a row. Bytes belong to a content id, a fresh UUID for every write, so a content id names one version of one file's bytes. A move or rename changes only path columns and never touches a chunk. After any statement that drops a reference, the store deletes the chunks of a content id that no `files` row in any thread names, in the same transaction. M3b can then copy a file to a child thread by inserting one `files` row that names the same content id.
- `FileRecord.storage` is `"sqlite"` for every file. Spindle has no external storage.

**Why not a directory on disk.** `spindle run` and `spindle chat` keep a thread in `:memory:` unless `--db` names a file, so no directory exists to write into. A second durable store also needs its own crash recovery against SQLite. A file written just before a crash, whose message was never committed, leaves an orphan. A message committed before its file leaves a reference to nothing. Disk files would also add Effect's `FileSystem` to the services that `ThreadState` runs with, which today are only `Registry` and the stores.

**Measured.** A throwaway probe wrote and read random bytes as BLOB chunks through `SqliteLive` on Node (`node:sqlite`) and on Bun, with a file database and `synchronous = FULL`. Every read returned `Uint8Array` chunks whose concatenated sha256 equaled the written bytes' sha256, for all twelve size and chunk pairs on both runtimes. Two failure cases left nothing behind on both runtimes. A transaction that failed after 50 of 100 chunks, and a process that sent itself SIGKILL after 50 of 100 chunks, each left zero chunk rows and zero message rows. After the kill, `PRAGMA integrity_check` returned `ok`. The probe ran twice per runtime on an arm64 Mac, and the table gives the second run. Write times moved by up to 1.6x between runs, so treat differences smaller than about 2x as noise. The probe does not test power loss or a disk that fills.

| Chunk | File | Node write | Bun write | Node read | Bun read |
|---|---|---|---|---|---|
| 256 KiB | 100 MiB | 425 ms | 316 ms | 25 ms | 24 ms |
| 1 MiB | 10 MiB | 33 ms | 36 ms | 2 ms | 2 ms |
| 1 MiB | 100 MiB | 410 ms | 315 ms | 22 ms | 21 ms |
| 4 MiB | 100 MiB | 251 ms | 187 ms | 29 ms | 26 ms |

A 1 MiB chunk wrote within about 1.7x of a 4 MiB chunk, inside the noise, and holds a quarter of the memory per streamed chunk. A write holds SQLite's write lock for its whole transaction, and the driver's 5-second `busy_timeout` only bounds how long other writers wait. Spindle therefore refuses more than 256 MiB of new bytes in one transaction, counted over every file the transaction writes, before it takes the lock. The probe puts that near one second of writing.

## 2. Whether a file write joins its message's transaction

It does, because both live in one database. This settles the second open question.

1. A new `ToolAttachment` in a tool result is stored in the same transaction that inserts the tool result message. A crash leaves both or neither.
2. A new file in `queueMessage` input is stored in the same transaction that inserts the queue entry. The queue entry then holds only references, so the queue payload stays small JSON. A queued message that is never delivered leaves its file in the thread, as any other written file stays.
3. `state.writeFile` and the other mutating methods commit in their own transaction, the way `setValue` does. A tool that writes a file and then fails leaves the file in place.

## 3. Paths

One module of pure functions, `store/file-path.ts`, owns path rules. Every method parses its path arguments there before any store call.

1. A stored path starts with `/` and has no trailing `/`. `a/b` and `/a/b/` both mean `/a/b`. `FileRecord.path` returns the stored form. The root is `/`.
2. An empty segment, `.`, or `..` is refused, as is a path that contains NUL or a lone UTF-16 surrogate. `\` is an ordinary character.
3. The root always exists and is a directory. It cannot be written, unlinked, removed, moved, or renamed, and `getFileStats` does not count it.
4. `name` is the last segment. `parent` is the path without it, so `/a` has parent `/`.
5. A segment may hold up to 255 UTF-8 bytes and a path up to 4096. These limits keep a path usable in the client API's `GET .../fs/{path}` route in M5.

## 4. `ThreadState` file methods

The methods live in a new module, `execution/thread-files.ts`, which `makeThreadState` spreads in place of the fourteen `unavailableAsync` entries. Each method runs `check()` first, as every handle method does. Writes pass `authorize` with the handle's `WriteOrigin`, the same gate as `setValue`, and check it again as the last statement before commit, so a handle that expired while chunks were written commits nothing. Reads check the gate that `readEnv` uses, so a terminated thread stays readable, but run in a deferred `BEGIN` transaction, as `MessageStore.history` does, so a long read does not take the write lock. In `docs/design/thread-ownership.md` the writes sit in the row "External update/delete or KV set/replace/delete" at rest and in the row "Same operations from a tool, flow hook or delivery hook" inside a flow.

**Writing.**

1. `writeFile(path, data, mimeType, options?)` creates or replaces a file. A string is stored as UTF-8. An `ArrayBuffer` or any `ArrayBuffer` view is copied before the method returns its promise, so a caller that reuses its buffer cannot change what is stored.
2. Missing parent directories are created. The spec's own example needs this, since it writes `/data/config.json` without making `/data` first.
3. Writing where a directory exists is refused. Writing below a path that is a file is refused.
4. Replacing a file keeps its `created_at`, gives it a new content id, and updates `updated_at`.
5. `options.metadata` must survive JSON storage, as message metadata must. `width` and `height` must be positive integers when given. `mimeType` must be a nonempty string. Spindle never sniffs a MIME type or reads image dimensions.
6. `mkdirFile(path)` creates missing parents. It returns the existing record when a directory is already there, so a retry converges. It refuses a path where a file exists.

**Reading.**

7. `readFile` returns a new `ArrayBuffer`, or `null` for a missing path. It refuses a directory.
8. `statFile` returns the record or `null`.
9. `readdirFile` returns direct children sorted by name in code-point order. A missing path returns `{ entries: [] }`, since Threads section 11.3 says empty results do not throw. A file path is refused.
10. `readFileStream` returns `null` for a missing path. Otherwise it yields one `FileChunk` per stored chunk, in order, with `totalChunks` taken from the record. Each step is one deferred read transaction that checks the handle's gate, checks that the path still holds the content id the stream opened with, and reads one chunk. A file under 1 MiB yields one chunk with `index: 0`, `totalChunks: 1`, and `isLast: true`. An aborted signal ends the iteration before the next read. If the file was replaced, moved, or deleted, the next step throws an error that says the file changed while it was being read, whether or not its old chunks still exist. An expired handle throws on the next step, as any call through it does.

**Removing and moving.**

11. `unlinkFile` deletes a file and resolves for a missing path. It refuses a directory.
12. `rmdirFile` deletes an empty directory and resolves for a missing path. It refuses a file and a directory with entries.
13. `moveFile(source, destination)` refuses a missing source, an existing destination, and a destination equal to or below the source. It refuses the move when any rewritten path would exceed section 3's limit. It creates the destination's missing parents. In one transaction it sets the moved row's `path`, `parent`, and `name`, and rewrites `path` and `parent` for every row below it. It returns the record at the new path.
14. `renameFile(path, newName)` is `moveFile` to the same parent. `newName` must be one valid segment under section 3, so `/` is refused.

**Searching and statistics.**

15. `findFiles(pattern)` returns the sorted paths of files, not directories, that match a glob. Spindle's own matcher in `store/file-path.ts` turns the glob into a regular expression. `*` and `?` stay within one segment, `**` spans segments, and `[...]` and `{a,b}` work as in a shell. A leading `/` is optional. `*` matches names that start with a dot. Node's and Bun's `path.matchesGlob` disagree on that last rule (measured on Node 26 and Bun 1.4.5), and core code may not import `node:path`, so Spindle uses neither.
16. `grepFiles(pattern)` compiles `new RegExp(pattern)` and refuses an invalid pattern. It reads every file whose bytes decode as UTF-8, skipping the rest. It returns one result per file with at least one matching line, sorted by path, with 1-based line numbers. Lines end at `\n`, and a trailing `\r` is removed. The cost grows with the bytes in the thread. User code is trusted in-process, per design question 5's recommendation, so Spindle sets no time limit on a pattern.
17. `getFileStats` counts file rows, directory rows other than the root, and the sum of file sizes, in one query.
18. `getFileThumbnail` returns `null`. Spindle has no image decoder, and this method alone does not earn a dependency. The package documents `null` as "not available". The client API's upload carries a client-made `thumbnail`, so M5 can store and return that.

## 5. Attachments that are new files

19. A `ToolAttachment` returned by a tool, or by a result hook, is stored at `/attachments/<uuid>`. The path never carries the attachment's name, because the name is user text that redaction may change, and a path is not redacted. The file record's `name` is the UUID. The message stores an `AttachmentRef` whose `id` is the file's content id, with its path, the attachment's redacted `name`, its `mimeType` (`application/octet-stream` when it holds a secret, for the file record too), the decoded size, and `width` and `height` when given. The package's documentation says new attachments go under `/attachments/`.
20. `storedResult` returns the message and a list of pending files. `commitMessage` passes them to `MessageStore.insertMessage`, which writes, inside its transaction and after `before_create_message` has run, each pending file whose path a final stored attachment still names. The path is the pending file's identity. For a reference that names a pending path, the store rewrites `id`, `size`, `mimeType`, `width`, and `height` from that file, because they describe bytes the runtime holds, as M2b locked `parent_id` and `depth`. A hook may change `name` and `description`, drop the reference, or point it at a different path. A pending file that no final reference names is never written. Every other reference that a message or a queue entry adds must name a file, not a directory, in the writing thread's tree. The store checks it in the same transaction, rewrites its `id`, `size`, `mimeType`, `width`, and `height` from the file's row, and keeps its `name` and `description`. The `mimeType` becomes `application/octet-stream` when it holds a secret, as rule 19 says. A missing path or a directory is refused with `FileRefused`, which names the path. A tool result is then stored again as an error without that reference, as rule 21 says, `queueMessage` rejects, and any other write fails with the error. A queued message's reference that its delivery carries unchanged is not checked again (rule 25), and each reference on the queue row exempts at most one identical reference, so a copy of it is new (fix rule F3). The store does all of this in one place, `pendingFiles` in `store/FileStore.ts`, which message writes, delivery, `queueMessage`, a human send, a crossing, and recovery's repair all reach (fix rule F2). It takes the writer's live set: a thread's set for its own writes, the send's effective set for a human send, the supervisor's defaults included, and the classification rule 50 names for a crossing. It adds every value the writing thread classifies, read in the write's transaction with `classifiedAt`, so a writer whose set is stale still checks with what another writer classified since (fix rule F5). It checks the path it will keep, the canonical one for a new reference, and the path as written, and drops a reference whose path holds a secret with rule 19's note. Every MIME type it takes from a file row goes through rule 19's replacement. A blocking child's answer is not a stored row of the parent's message, so its references are new on the tool result. Live completion and recovery's repair after a crash both check them, and a missing copy leaves both with the same error result under rule 21 (fix rule F4).
21. Data that is not valid base64 (`Base64.decode` from `effect/encoding`), or new bytes over the 256 MiB transaction limit, make the result an error. So does a store refusal that leaves the database writable, such as `/attachments` already being a file. The attempted transaction rolls back, and the result is stored again without the files. Its text keeps the tool's own text and says which file Spindle could not store and why. `commitMessage` in `messages.ts` catches the refusal and stores the prepared message again, so no `before_create_message` hook runs twice. A crash or a full disk is a storage error, not a refusal, and fails the step as it does today.
22. `invokeTool` from a tool returns the callee's `ToolAttachment` entries to the calling tool unchanged and writes nothing, because no message is stored. The calling tool may return them, and then rule 19 applies to its result.
23. `queueMessage` accepts `ToolAttachment` entries under rules 19 and 21. `ThreadSupervisor.admit` passes the pending files beside the queue entry to `RunStore.admit`, which writes them in the queue insert's transaction. The queue payload holds references only, checked under rule 20, so a reference whose path holds a secret never reaches the queue row. Invalid data rejects the call, and nothing is written.
24. `initAttachmentsProperty` resolves each path through the store. A file gives a reference built from its record. A missing path or a directory is an error that names the path. For a nested prompt, the outer call gets an error `ToolResult`. For a handoff, `execution/handoff.ts` resolves the references before `setAgent` and carries them to the target's first message in `step.ts`, so a missing file refuses the handoff and the thread keeps its owner. The M2b fallback that synthesized `application/octet-stream` references is deleted.
25. Stored history keeps references as written. A reference whose file was later moved, deleted, or replaced stays in the message. A queued message keeps the references its admission checked, and its delivery carries them under rule 20.

## 6. Images in requests

26. Assembly turns an attachment into an image part only when all of these hold.
    - The model's `capabilities.supportsImages` is `true`. Models section 5.3 makes the default `false`.
    - The `mimeType` starts with `image/`.
    - The message is among the newest `recentImageThreshold` messages of the history that `filter_messages` returned. The default is 10. Every row counts toward that window, including rows this side does not see or sends without images.
    - The file at the reference's path still has the content id that is the reference's `id`. A file replaced with different bytes of the same length therefore falls back to the description.
    - The file record, not the reference, has a MIME type of `image/png`, `image/jpeg`, `image/gif`, or `image/webp`, the formats that chat completions vision endpoints share, and the part takes that type.
    - The file holds between 1 byte and 5 MiB. The images of one request hold at most 20 MiB in all, filled newest first. An endpoint refuses an empty or oversized image on every request until the message ages out, so such a file keeps its description instead.

    The image part is `{ type: 'image', data, mediaType }`, with the bytes in base64. Rules 26 to 29 govern this conversion only. Parts that `prefilter_llm_history` adds afterwards skip the conversion, so `supportsImages` and `recentImageThreshold` do not filter them, but they still pass the final check of `docs/design/secrets.md` section 3, which redacts secrets in every part as it does today.
27. Every other attachment keeps today's text description, the one Prompts section 7 gives older images. A non-image file never becomes a `file` part, because no capability says a model accepts one.
28. A message in the user perspective gets its text, then the description of each attachment, then the image parts. A message in the assistant perspective keeps text and descriptions only, because the package types assistant content as a string. That leaves Prompts section 7's first rule partial for assistant-perspective messages.
29. A tool result keeps its own content, including the error envelope that `llm-history.ts` turns into `tool_status: "error"`. Its image parts stay in its tool message through `prefilter_llm_history`, which sees them as content parts. After the last hook and before the final check, assembly moves the image parts of each run of tool messages into one `user` message right after the run, labelled by tool call. Every provider, `observe`, and `--dump-requests` receive only the package's message types, and no tool message holds an image part. The provider receives no message between a call and any of its results. A provider called directly with an image part in a tool message still sends `[image content]`.
30. Assembly reads image bytes in one query. It joins the distinct selected pairs of path and content id to `files` on thread, path, and content id, applies rule 26's type and size tests from the file record, and then joins `file_chunks` in order. It runs only when at least one reference passes the first three tests of rule 26, and it reads at most `recentImageThreshold` messages' images.
31. `execution/llm-history.ts` already passes `image` part data through without redaction, and that stays. The payload of a `data:` URL in an `image_url` part is kept the same way, and only the URL's header is redacted. Projection, the wire, and `--dump-requests` recognize `data:` without regard to case. A secret is never searched for inside base64.
32. `--dump-requests` prints an image part's `data`, and the payload of a `data:` URL, as `<N bytes>` instead of the base64 text.

## 7. Decisions the spec leaves open

### Decided by the operator on 2026-11-29

1. **The attachment-copying statements move to M3b.** 15 of the 23 statements the ledger assigns to M3a describe what crosses between a parent thread and a child thread. No child thread exists before M3b, so no M3a test can show any of them. M3a does not build a copy method that nothing calls. Section 1's content id makes M3b's copy a one-row insert per file. This narrows the scope that `docs/plans/milestones.md` gave M3a, which names attachment copying. `specification:agents:38b9d170` names the argument that holds a session tool's attachment paths. On a root thread the selected paths reach no reader, because only a parent consumes a stop or fail payload, so its test moves with the rest.
2. **Images only.** Only `image/*` attachments become content parts. A PDF stays a description until a model capability for files exists.
3. **No thumbnails.** `getFileThumbnail` returns `null` until M5 stores the client's thumbnail.
4. **A limit of 256 MiB of new bytes per transaction.** The limit is Spindle's, not the spec's.
5. **No images in the assistant perspective.** The package types assistant content as a string, so an image attached to a message in the assistant perspective stays a description. `infrastructure:runtime:a3bd2fbf` and `specification:prompts:49f402d9` stay partial for that case.

### Implementation details decided by this note

- Chunks hold 1 MiB. The package's comment says files over 1.75 MB are chunked. The spec names no threshold.
- `created_at` and `updated_at` are microseconds, like `ThreadState.createdAt`. Every record has `metadata`, `{}` when none was given. `width` and `height` appear only when known.
- Missing parents are created, `mkdirFile` is idempotent, and removing a missing path resolves.
- The tables get migration `0012`.

## 8. Failure modes

1. **A crash during a write.** The transaction never commits. No partial file and no chunk without a row remains.
2. **A crash between a tool's return and its stored result.** Neither the result nor its new files exist. Recovery treats the call as it does today.
3. **An at-rest handle writes while a flow runs.** `authorize` fences it exactly as it fences `setValue`.
4. **A stale flow writes after a handoff or termination.** `authorize` refuses it with `FlowEnded` or `ThreadTerminated`.
5. **A tool writes very large files.** Spindle refuses more than 256 MiB of new bytes in one transaction before it takes the lock. A smaller large write delays other writers by up to the measured time.
6. **The disk fills.** SQLite fails the statement, the transaction rolls back, and the method rejects with the store error. Threads section 11.3 says storage errors throw.
7. **User code passes a buffer that it then reuses.** Rule 1 copies it first.
8. **User code reads a stream after its handle expired or after the file changed.** Rule 10 throws on the next step. Chunks already yielded stay valid.
9. **A hook rewrites an attachment's file facts.** Rule 20 rewrites them from the bytes the runtime holds, so a stored reference never disagrees with its file.
10. **A model names a path in a tool argument.** The tool calls `ThreadState`, and section 3 refuses `..` and every other escape. A thread reaches only its own rows, because every query names `thread_id`.
11. **A model names a secret in an attachment's name.** The name is redacted in the reference and never reaches a path, under rule 19.
12. **`:memory:` holds every file in RAM.** That is the debug default, and `--db` moves files to disk with the messages.

## 9. Performance guard

1. A step that stores no new file and has no image reference eligible under rule 26 runs no new statement.
2. Storing a tool result runs a constant number of statements per new file plus one per chunk.
3. Assembly reads bytes only for rule 26's selected references, so its cost is bounded by `recentImageThreshold` and the size of those images, not by thread length.
4. Directory listings, `statFile`, and moves use the `(thread_id, path)` key or the `(thread_id, parent, name)` index. `findFiles`, `grepFiles`, and `getFileStats` scan the thread's file rows, as their semantics require.

## 10. To record in `DIVERGENCES.md` during the build

1. `moveFile` and `renameFile` appear on the File System page and in the package. The Threads page leaves them out of its method table and its `ThreadState` listing. Spindle implements them.
2. `/attachments/` comes from the package's documentation only. Spindle follows it, and names each new file by a UUID alone.
3. The chunk size and the 256 MiB transaction limit go under "Limits that Spindle sets where the spec allows one".
4. `FileRecord.storage` is always `"sqlite"`, so the external-storage rule of `readFileStream` never applies.
5. `getFileThumbnail` returns `null`.
6. Only images become content parts. A tool result's images travel in a user message after its group of results on chat completions endpoints. An assistant-perspective message keeps descriptions.
7. Spindle's glob dialect, and `*` matching names that start with a dot.
8. `writeFile` accepts `ArrayBuffer` views as well as an `ArrayBuffer`.
9. The runtime rewrites the file facts of a new attachment's reference after `before_create_message`, under rule 20.
10. Update "queueMessage takes attachment references only", which no longer holds.
11. Update the Prompt tools entry on `initAttachmentsProperty`, whose fallback is gone.

## 11. Ledger mapping

### Statements M3a settles (8, two of them as partial)

| Requirement ID | Settled as | Rules |
|---|---|---|
| `specification:threads/filesystem:d68feaee` | covered | 13 |
| `specification:threads/filesystem:d3e6aa89` | covered | 13 |
| `specification:threads/filesystem:8d80337e` | covered | 14 |
| `specification:threads/filesystem:108c7bf5` | covered | 10 |
| `specification:threads/filesystem:a77524c1` | not-testable | Section 1, since Spindle stores no external file |
| `infrastructure:runtime:a3bd2fbf` | partial | 26 to 29, and operator choice 5 |
| `specification:prompts:49f402d9` | partial | 26, 28, and operator choice 5 |
| `specification:prompts:aac9da80` | covered | 26, 27 |

### Statements that move to M3b (15)

`infrastructure:runtime:128dcfef`, `infrastructure:runtime:ad46a01d`, `infrastructure:runtime:927e781c`, `infrastructure:runtime:65371315`, `specification:subagents:33a03ae5`, `specification:subagents:f3d43096`, `specification:subagents:332f8028`, `specification:subagents:99c0788e`, `specification:threads:d5168724`, `specification:threads:d5d4f874`, `specification:threads:9e3d249c`, `specification:tools:f50277e6`, `specification:tools:70b6bb88`, `specification:tools:1bd04cf2`, `specification:agents:38b9d170`. Each reason names the child thread that M3b brings.

### Partial statements M3a closes or advances

- Closes `specification:hooks:8e371f2b` (rules 19 and 20), `specification:threads:b7c8285e` (rule 23), `specification:prompts:149b9d7b` (rule 26), and `infrastructure:runtime:244b7d29` (rule 26, where a model without `supportsImages` gets descriptions and the stored references stay).
- Advances `specification:threads:a22d57c1` (missing-file reads return `null` or empty results, and M4 and M7 still owe theirs) and `specification:models:57723af5` (`supportsImages` is read, and M7 owes the rest).
- `specification:prompts:949d0585` stays covered. Its test changes for rule 24.

### Found while reading, to add to `requirements.extra.json`

1. `specification/threads/filesystem.md:3`. Two separate invocations of the same thread see the same file tree.
2. `specification/threads/filesystem.md:13` to `21`. The nine rows of the `FileRecord` table.
3. `specification/threads/filesystem.md:81` and `82`. Both return the moved entry's `FileRecord` at its new path.
4. `specification/threads/filesystem.md:95` and `96`. Moving a directory relocates its entire subtree.
5. `specification/threads/filesystem.md:104` and `105`. No moving a directory into itself.
6. `specification/threads/filesystem.md:174`, `176`, `177`, and `179`. A missing file returns `null`, a small file is one chunk, a large file yields several chunks, and abort stops the stream. Line 178's ordering rule already has an id.
7. `specification/threads.md:18`. A thread has isolated storage for messages and files.
8. `specification/threads.md:71` to `82`. The twelve file method rows of the method table.
9. `specification/threads/messages.md:53`. An attachment is a file in the thread's file system.
10. `specification/models.md:109`. `supportsImages` defaults to `false`.

## 12. Not in M3a

- Copying files between threads, and every statement in section 11's M3b list.
- Deleting a thread's files with the thread. Nothing deletes a thread before the client API's delete route in M5, which must delete files too.
- Storing a client's upload and serving `GET .../fs/{path}`, which belong to M5.
- Thumbnails, file content parts, and any image decoding.
- At-rest encryption of file bytes, which waits for the same key boundary as `thread_env`.
