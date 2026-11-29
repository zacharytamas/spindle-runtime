# Thread files and attachments

**Status.** Draft for milestone M3a, written on 2026-11-29 from Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` 0.45.13, and Spindle at `d7155ef`. Section 7 separates the choices the operator can overrule from implementation details.

Today a thread has no files. `ThreadState` rejects all fourteen file methods with "It arrives with M3". A tool's new file is dropped with a note. `queueMessage` refuses a new file. `initAttachmentsProperty` synthesizes a reference for a path it does not know. Every attachment reaches the model as a line of text. M3a gives each thread a durable file tree, stores new files from tools and queued messages in it, and sends recent images to a model that accepts them.

## 1. Where files live

Files live in the thread's SQLite database, in two new tables. This settles the first open question in `docs/plans/milestones.md`.

- `files` holds one row per file or directory. Its columns are `thread_id`, `path`, `parent`, `name`, `id`, `is_directory`, `mime_type`, `size`, `content_id`, `metadata`, `width`, `height`, `created_at`, and `updated_at`. The key is `(thread_id, path)`. An index on `(thread_id, parent, name)` serves directory listings, and an index on `content_id` serves the content rule below.
- `file_chunks` holds the bytes. Its columns are `content_id`, `idx`, and `data BLOB`, with a unique key on `(content_id, idx)`. A chunk holds 1 MiB, and the last chunk holds the rest.
- Both tables are `STRICT`. `files` is `WITHOUT ROWID`. `file_chunks` keeps its rowid, because SQLite advises `WITHOUT ROWID` only for rows smaller than about a twentieth of a page.
- A path names a row. Bytes belong to a content id. A write gives the file a new content id. A move or rename changes only path columns and never touches a chunk. After any statement that drops a reference, the store deletes the chunks of a content id that no `files` row names, in the same transaction. M3b can then copy a file to a child thread by inserting one `files` row that names the same content id.
- `FileRecord.storage` is `"sqlite"` for every file. Spindle has no external storage.

**Why not a directory on disk.** `spindle run` and `spindle chat` keep a thread in `:memory:` unless `--db` names a file, so no directory exists to write into. A second durable store also needs its own crash recovery against SQLite. A file written just before a crash, whose message was never committed, leaves an orphan. A message committed before its file leaves a reference to nothing. Disk files would also add Effect's `FileSystem` to the services that `ThreadState` runs with, which today are only `Registry` and the stores.

**Measured.** A throwaway probe wrote and read BLOB chunks through `SqliteLive` on Node (`node:sqlite`) and on Bun, with a file database and `synchronous = FULL`. It ran once per runtime on an arm64 Mac, so treat differences smaller than about 2x as noise. Every read returned a `Uint8Array` equal to the bytes written, on both runtimes.

| Chunk | File | Node write | Bun write | Node read | Bun read |
|---|---|---|---|---|---|
| 256 KiB | 100 MiB | 656 ms | 324 ms | 26 ms | 27 ms |
| 1 MiB | 10 MiB | 33 ms | 40 ms | 2 ms | 4 ms |
| 1 MiB | 100 MiB | 353 ms | 311 ms | 21 ms | 23 ms |
| 4 MiB | 100 MiB | 259 ms | 246 ms | 28 ms | 27 ms |

A 1 MiB chunk writes within about 1.4x of a 4 MiB chunk and holds a quarter of the memory per streamed chunk. A write holds SQLite's write lock for its whole transaction. Other writers wait up to the driver's 5-second `busy_timeout`, so Spindle refuses a single file larger than 256 MiB, which the probe puts near one second of writing.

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

The methods live in a new module, `execution/thread-files.ts`, which `makeThreadState` spreads in place of the fourteen `unavailableAsync` entries. Each method runs `check()` first, as every handle method does. Reads pass the same gate as `readEnv`, so a terminated thread stays readable. Writes pass `authorize` with the handle's `WriteOrigin`, the same gate as `setValue`. In `docs/design/thread-ownership.md` they sit in the row "External update/delete or KV set/replace/delete" at rest and in the row "Same operations from a tool, flow hook or delivery hook" inside a flow.

**Writing.**

1. `writeFile(path, data, mimeType, options?)` creates or replaces a file. A string is stored as UTF-8. An `ArrayBuffer` or any `ArrayBuffer` view is copied before the method returns its promise, so a caller that reuses its buffer cannot change what is stored.
2. Missing parent directories are created. The spec's own example needs this, since it writes `/data/config.json` without making `/data` first.
3. Writing where a directory exists is refused. Writing below a path that is a file is refused.
4. Replacing a file keeps its `id` and `created_at`, sets a new content id, and updates `updated_at`.
5. `options.metadata` must survive JSON storage, as message metadata must. `width` and `height` must be positive integers when given. `mimeType` must be a nonempty string. Spindle never sniffs a MIME type or reads image dimensions.
6. `mkdirFile(path)` creates missing parents. It returns the existing record when a directory is already there, so a retry converges. It refuses a path where a file exists.

**Reading.**

7. `readFile` returns a new `ArrayBuffer`, or `null` for a missing path. It refuses a directory.
8. `statFile` returns the record or `null`.
9. `readdirFile` returns direct children sorted by name in code-point order. A missing path returns `{ entries: [] }`, since Threads section 11.3 says empty results do not throw. A file path is refused.
10. `readFileStream` returns `null` for a missing path. Otherwise it yields one `FileChunk` per stored chunk, reading one row per step, in order, with `totalChunks` taken from the record. A file under 1 MiB yields one chunk with `index: 0`, `totalChunks: 1`, and `isLast: true`. An aborted signal ends the iteration before the next read. The stream reads the content id it saw when it opened. If a write replaced the file and its old chunks are gone, the next step throws an error that says the file changed while it was being read. An expired handle throws on the next step, as any call through it does.

**Removing and moving.**

11. `unlinkFile` deletes a file and resolves for a missing path. It refuses a directory.
12. `rmdirFile` deletes an empty directory and resolves for a missing path. It refuses a file and a directory with entries.
13. `moveFile(source, destination)` refuses a missing source, an existing destination, and a destination equal to or below the source. It creates the destination's missing parents. A directory moves with its subtree in one `UPDATE` that rewrites `path` and `parent` for every row at or below the source. It returns the record at the new path.
14. `renameFile(path, newName)` is `moveFile` to the same parent. `newName` must be one valid segment under section 3, so `/` is refused.

**Searching and statistics.**

15. `findFiles(pattern)` returns the sorted paths of files, not directories, that match a glob. Spindle's own matcher in `store/file-path.ts` turns the glob into a regular expression. `*` and `?` stay within one segment, `**` spans segments, and `[...]` and `{a,b}` work as in a shell. A leading `/` is optional. `*` matches names that start with a dot. Node's and Bun's `path.matchesGlob` disagree on that last rule (measured on Node 26 and Bun 1.4.5), and core code may not import `node:path`, so Spindle uses neither.
16. `grepFiles(pattern)` compiles `new RegExp(pattern)` and refuses an invalid pattern. It reads every file whose bytes decode as UTF-8, skipping the rest. It returns one result per file with at least one matching line, sorted by path, with 1-based line numbers. Lines end at `\n`, and a trailing `\r` is removed. The cost grows with the bytes in the thread. User code is trusted in-process, per design question 5's recommendation, so Spindle sets no time limit on a pattern.
17. `getFileStats` counts file rows, directory rows other than the root, and the sum of file sizes, in one query.
18. `getFileThumbnail` returns `null`. Spindle has no image decoder, and this method alone does not earn a dependency. The package documents `null` as "not available". The client API's upload carries a client-made `thumbnail`, so M5 can store and return that.

## 5. Attachments that are new files

19. A `ToolAttachment` returned by a tool, or by a result hook, is stored at `/attachments/<uuid>-<name>`, where each `/` in `name` becomes `_`. The package's documentation says new attachments go under `/attachments/`. The message stores an `AttachmentRef` with the file's `id`, its path, the attachment's `name` and `mimeType`, the decoded size, and `width` and `height` when given.
20. `storedResult` returns the message and a list of pending files. `MessageStore.insertMessage` writes, inside its transaction, each pending file whose path the final stored attachments still name, after `before_create_message` has run. A file that a hook dropped is never written.
21. Data that is not valid base64 (`Base64.decode` from `effect/encoding`), or that exceeds 256 MiB, makes the result an error. The stored text keeps the tool's own text and says which file Spindle could not store and why. This follows today's dropped-file path.
22. `queueMessage` accepts `ToolAttachment` entries under the same rules. It writes them in the queue entry's transaction and queues references. Invalid data rejects the call, and nothing is written.
23. `initAttachmentsProperty` resolves each path through the store. A file gives a reference built from its record. A missing path or a directory makes the nested prompt's call an error `ToolResult` that names the path. The M2b fallback that synthesized `application/octet-stream` references is deleted.
24. Stored history keeps references as written. A reference whose file was later moved, deleted, or replaced stays in the message.

## 6. Images in requests

25. An attachment becomes an image part only when all of these hold.
    - The model's `capabilities.supportsImages` is `true`. Models section 5.3 makes the default `false`.
    - The `mimeType` starts with `image/`.
    - The message is among the newest `recentImageThreshold` messages of the history that `filter_messages` returned. The default is 10.
    - A file still exists at the reference's path with the same size and MIME type.

    The image part is `{ type: 'image', data, mediaType }`, with the bytes in base64.
26. Every other attachment keeps today's text description, the one Prompts section 7 gives older images. A non-image file never becomes a `file` part, because no capability says a model accepts one.
27. A message in the user perspective gets its text, then the description of each attachment, then the image parts. A tool result gets the same content as `ProviderToolResultContent` parts. A message in the assistant perspective keeps text only, because the package types assistant content as a string.
28. Chat completions accept no image in a tool message. The OpenAI-compatible provider therefore sends a tool result's text in the tool message and its image parts in one `user` message right after the group of tool results. Today `toolResultText` turns each image part into `[image content]`.
29. Assembly reads image bytes in one query for the references that rule 25 selects. Its reads are bounded by `recentImageThreshold`, not by thread length.
30. `execution/llm-history.ts` already passes `image` part data through without redaction, and that stays. A secret is never searched for inside base64.
31. `--dump-requests` prints an image part's `data` as `<N bytes>` instead of the base64 text.

## 7. Decisions the spec leaves open

### For the operator, each with the default this note takes

1. **The attachment-copying statements move to M3b.** 15 of the 23 statements the ledger assigns to M3a describe what crosses between a parent thread and a child thread. No child thread exists before M3b, so no M3a test can show any of them. M3a does not build a copy method that nothing calls. Section 1's content id makes M3b's copy a one-row insert per file. This narrows the scope that `docs/plans/milestones.md` gave M3a, which names attachment copying.
2. **Images only.** Only `image/*` attachments become content parts. A PDF stays a description until a model capability for files exists.
3. **No thumbnails.** `getFileThumbnail` returns `null` until M5 stores the client's thumbnail.
4. **A size limit of 256 MiB per file.** The limit is Spindle's, not the spec's.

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
5. **A tool writes a very large file.** Spindle refuses data over 256 MiB before it opens a transaction. A smaller large write delays other writers by up to the measured time.
6. **The disk fills.** SQLite fails the statement, the transaction rolls back, and the method rejects with the store error. Threads section 11.3 says storage errors throw.
7. **User code passes a buffer that it then reuses.** Rule 1 copies it first.
8. **User code reads a stream after its handle expired or after the file changed.** Rule 10 throws on the next step. Chunks already yielded stay valid.
9. **A model names a path in a tool argument.** The tool calls `ThreadState`, and section 3 refuses `..` and every other escape. A thread reaches only its own rows, because every query names `thread_id`.
10. **`:memory:` holds every file in RAM.** That is the debug default, and `--db` moves files to disk with the messages.

## 9. Performance guard

1. A step that stores no new file runs no new statement.
2. Storing a tool result runs a constant number of statements per new file plus one per chunk.
3. Assembly reads bytes only for rule 25's selected references, so its cost is bounded by `recentImageThreshold` and the size of those images, not by thread length.
4. Directory listings, `statFile`, and moves use the `(thread_id, path)` key or the `(thread_id, parent, name)` index. `findFiles`, `grepFiles`, and `getFileStats` scan the thread's file rows, as their semantics require.

## 10. To record in `DIVERGENCES.md` during the build

1. `moveFile` and `renameFile` appear on the File System page and in the package. The Threads page leaves them out of its method table and its `ThreadState` listing. Spindle implements them.
2. `/attachments/` comes from the package's documentation only. Spindle follows it.
3. The chunk size and the 256 MiB limit go under "Limits that Spindle sets where the spec allows one".
4. `FileRecord.storage` is always `"sqlite"`, so the external-storage rule of `readFileStream` never applies.
5. `getFileThumbnail` returns `null`.
6. Only images become content parts, and a tool result's images travel in a following user message on chat completions endpoints.
7. Spindle's glob dialect, and `*` matching names that start with a dot.
8. `writeFile` accepts `ArrayBuffer` views as well as an `ArrayBuffer`.
9. Update "queueMessage takes attachment references only", which no longer holds.
10. Update the Prompt tools entry on `initAttachmentsProperty`, whose fallback is gone.

## 11. Ledger mapping

### Statements M3a settles (8)

| Requirement ID | Settled as | Rules |
|---|---|---|
| `specification:threads/filesystem:d68feaee` | covered | 13 |
| `specification:threads/filesystem:d3e6aa89` | covered | 13 |
| `specification:threads/filesystem:8d80337e` | covered | 14 |
| `specification:threads/filesystem:108c7bf5` | covered | 10 |
| `specification:threads/filesystem:a77524c1` | not-testable | Section 1, since Spindle stores no external file |
| `infrastructure:runtime:a3bd2fbf` | covered | 25 to 28 |
| `specification:prompts:49f402d9` | covered | 25 |
| `specification:prompts:aac9da80` | covered | 25, 26 |

### Statements that move to M3b (15)

`infrastructure:runtime:128dcfef`, `infrastructure:runtime:ad46a01d`, `infrastructure:runtime:927e781c`, `infrastructure:runtime:65371315`, `specification:subagents:33a03ae5`, `specification:subagents:f3d43096`, `specification:subagents:332f8028`, `specification:subagents:99c0788e`, `specification:threads:d5168724`, `specification:threads:d5d4f874`, `specification:threads:9e3d249c`, `specification:tools:f50277e6`, `specification:tools:70b6bb88`, `specification:tools:1bd04cf2`, `specification:agents:38b9d170`. Each reason names the child thread that M3b brings.

### Partial statements M3a closes or advances

- Closes `specification:hooks:8e371f2b` (rules 19 and 20), `specification:threads:b7c8285e` (rule 22), `specification:prompts:149b9d7b` (rule 25), and `infrastructure:runtime:244b7d29` (rule 25, where a model without `supportsImages` gets descriptions and the stored references stay).
- Advances `specification:threads:a22d57c1` (missing-file reads return `null` or empty results, and M4 and M7 still owe theirs) and `specification:models:57723af5` (`supportsImages` is read, and M7 owes the rest).
- `specification:prompts:949d0585` stays covered. Its test changes for rule 23.

### Found while reading, to add to `requirements.extra.json`

1. `specification/threads/filesystem.md:3`. Two separate invocations of the same thread see the same file tree.
2. `specification/threads/filesystem.md:13` to `21`. The nine rows of the `FileRecord` table.
3. `specification/threads/filesystem.md:81` and `82`. Both return the moved entry's `FileRecord` at its new path.
4. `specification/threads/filesystem.md:95` and `96`. Moving a directory relocates its entire subtree.
5. `specification/threads/filesystem.md:104` and `105`. No moving a directory into itself.
6. `specification/threads/filesystem.md:174`, `176`, `177`, and `179`. A missing file returns `null`, a small file is one chunk, chunks come in order, and abort stops the stream.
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
