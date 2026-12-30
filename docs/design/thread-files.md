# Thread files and attachments

Each thread has its own file tree. The [Client API](client-api.md) exposes files to authorized callers. [Subagent file transfers](subagents.md#11-files-across-threads) copy attachments between trees.

## 1. Where files live

Files live in the thread's SQLite database.

- `files` holds one row per file or directory. Its columns are `thread_id`, `path`, `parent`, `name`, `is_directory`, `mime_type`, `size`, `content_id`, `metadata`, `width`, `height`, `created_at`, `updated_at`, and `move_id`. The key is `(thread_id, path)`. An index on `(thread_id, parent, name)` serves directory listings, and an index on `content_id` serves the content rule below.
- `file_chunks` holds the bytes. Its columns are `content_id`, `idx`, and `data BLOB`, with a unique key on `(content_id, idx)`. A chunk holds 1 MiB, and the last chunk holds the rest.
- Both tables are `STRICT`. `files` is `WITHOUT ROWID`. `file_chunks` keeps its rowid, because SQLite advises `WITHOUT ROWID` only for rows smaller than about a twentieth of a page.
- A path names a row. Bytes belong to a content id, a fresh UUID for every write, so a content id names one version of one file's bytes. A move or rename changes only path columns and never touches a chunk. After any statement that drops a reference, the store deletes the chunks of a content id that no `files` row in any thread names, in the same transaction. Spindle can copy a file to a child thread by inserting one `files` row that names the same content id.
- `FileRecord.storage` is `"sqlite"` for every file. Spindle has no external storage.

**Why not a directory on disk.** `spindle run` and `spindle chat` keep a thread in `:memory:` unless `--db` names a file, so no directory exists to write into. A second durable store also needs crash recovery coordinated with SQLite: a file written before a crash whose message never committed leaves an orphan, and a message committed before its file leaves a dangling reference. Disk files would also add Effect's `FileSystem` to the services `ThreadState` requires, which otherwise are only `Registry` and the stores.

**Measured.** A throwaway probe wrote and read random bytes as BLOB chunks through `SqliteLive` on Node (`node:sqlite`) and on Bun, with a file database and `synchronous = FULL`. Every read returned `Uint8Array` chunks whose concatenated sha256 equaled the written bytes' sha256, for all twelve size and chunk pairs on both runtimes. Two failure cases left nothing behind on both runtimes. A transaction that failed after 50 of 100 chunks, and a process that sent itself SIGKILL after 50 of 100 chunks, each left zero chunk rows and zero message rows. After the kill, `PRAGMA integrity_check` returned `ok`. The probe ran twice per runtime on an arm64 Mac, and the table gives the second run. Write times moved by up to 1.6x between runs, so treat differences smaller than about 2x as noise. The probe does not test power loss or a disk that fills.

| Chunk | File | Node write | Bun write | Node read | Bun read |
|---|---|---|---|---|---|
| 256 KiB | 100 MiB | 425 ms | 316 ms | 25 ms | 24 ms |
| 1 MiB | 10 MiB | 33 ms | 36 ms | 2 ms | 2 ms |
| 1 MiB | 100 MiB | 410 ms | 315 ms | 22 ms | 21 ms |
| 4 MiB | 100 MiB | 251 ms | 187 ms | 29 ms | 26 ms |

A 1 MiB chunk wrote within about 1.7x of a 4 MiB chunk, inside the noise, and holds a quarter of the memory per streamed chunk. A write holds SQLite's write lock for its whole transaction, and the driver's 5-second `busy_timeout` only bounds how long other writers wait. Spindle therefore refuses more than 256 MiB of new bytes in one transaction, counted over every file the transaction writes, before it takes the lock. The probe puts that near one second of writing.

## 2. Whether a file write joins its message's transaction

File and message writes can share a transaction because both use the same database.

1. A new `ToolAttachment` in a tool result is stored in the same transaction that inserts the tool result message. A crash leaves both or neither.
2. A new file in `queueMessage` input is stored in the same transaction that inserts the queue entry. The queue entry then holds only references, so the queue payload stays small JSON. A queued message that is never delivered leaves its file in the thread, as any other written file stays.
3. `state.writeFile` and the other mutating methods commit in their own transaction, the way `setValue` does. A tool that writes a file and then fails leaves the file in place.

## 3. Paths

One module of pure functions, `store/file-path.ts`, owns path rules. Every method parses its path arguments there before any store call.

1. A stored path starts with `/` and has no trailing `/`. `a/b` and `/a/b/` both mean `/a/b`. `FileRecord.path` returns the stored form. The root is `/`.
2. An empty segment, `.`, or `..` is refused, as is a path that contains NUL or a lone UTF-16 surrogate. `\` is an ordinary character.
3. The root always exists and is a directory. It cannot be written, unlinked, removed, moved, or renamed, and `getFileStats` does not count it.
4. `name` is the last segment. `parent` is the path without it, so `/a` has parent `/`.
5. A segment may hold up to 255 UTF-8 bytes and a path up to 4096. These limits keep a path usable in the client API's `GET .../fs/{path}` route.

## 4. `ThreadState` file methods

The [file methods](../../packages/runtime/src/execution/thread-files.ts) check the handle before access. Writes also check the origin before commit. An expired handle cannot commit chunks. Reads use a deferred transaction and remain available after termination.

**Writing.**

1. `writeFile(path, data, mimeType, options?)` creates or replaces a file. A string is stored as UTF-8. An `ArrayBuffer` or any `ArrayBuffer` view is copied before the method returns its promise, so a caller that reuses its buffer cannot change what is stored. A detached buffer is refused with `InvalidArguments`.
2. Missing parent directories are created. The spec's own example needs this, since it writes `/data/config.json` without making `/data` first.
3. Writing where a directory exists is refused. Writing below a path that is a file is refused.
4. Replacing a file keeps its `created_at`, gives it a new content id, and updates `updated_at`.
5. `options.metadata` must survive JSON storage, as message metadata must. `width` and `height` must be positive integers when given. `mimeType` must be a nonempty string. Spindle never sniffs a MIME type or reads image dimensions.
6. `mkdirFile(path)` creates missing parents. It returns the existing record when a directory is already there, so a retry converges. It refuses a path where a file exists.

**Reading.**

7. `readFile` returns a new `ArrayBuffer`, or `null` for a missing path. It refuses a directory.
8. `statFile` returns the record or `null`.
9. `readdirFile` returns direct children sorted by name in code-point order. A missing path returns `{ entries: [] }`, since Threads section 11.3 says empty results do not throw. A file path is refused.
10. `readFileStream` returns `null` for a missing path. Otherwise it yields one `FileChunk` per stored chunk, in order, with `totalChunks` taken from the record. Each step is one deferred read transaction that checks the handle's gate, checks that the path still holds the content id and the `move_id` the stream opened with, and reads one chunk. Every move stamps the rows it moves with a fresh `move_id` (migration `0037`), because a move keeps the content id and copies share one: a file moved away and back, or another copy moved into the path, would otherwise pass the content check. A file under 1 MiB yields one chunk with `index: 0`, `totalChunks: 1`, and `isLast: true`. An aborted signal ends the iteration before the next read. If the file was replaced, moved, or deleted, the next step throws an error that says the file changed while it was being read, whether or not its old chunks still exist. An expired handle throws on the next step, as any call through it does.

**Removing and moving.**

11. `unlinkFile` deletes a file and resolves for a missing path. It refuses a directory.
12. `rmdirFile` deletes an empty directory and resolves for a missing path. It refuses a file and a directory with entries.
13. `moveFile(source, destination)` refuses a missing source, an existing destination, and a destination equal to or below the source. It refuses the move when any rewritten path would exceed section 3's limit. It creates the destination's missing parents. In one transaction it sets the moved row's `path`, `parent`, and `name`, and rewrites `path` and `parent` for every row below it. It returns the record at the new path.
14. `renameFile(path, newName)` is `moveFile` to the same parent. `newName` must be one valid segment under section 3, so `/` is refused.

**Searching and statistics.**

15. `findFiles(pattern)` returns the sorted paths of files, not directories, that match a glob. Spindle's own matcher in `store/file-path.ts` turns the glob into a regular expression. `*` and `?` stay within one segment, `**` spans segments, and `[...]` and `{a,b}` work as in a shell. A leading `/` is optional. `*` matches names that start with a dot. Node's and Bun's `path.matchesGlob` disagree on that last rule (measured on Node 26 and Bun 1.4.5), and core code may not import `node:path`, so Spindle uses neither.
16. `grepFiles(pattern)` compiles `new RegExp(pattern)` and refuses an invalid pattern. It reads every file whose bytes decode as UTF-8, skipping the rest. It returns one result per file with at least one matching line, sorted by path, with 1-based line numbers. Lines end at `\n`, with any trailing `\r` removed. The cost grows with the bytes in the thread. Because in-process user code is trusted ([user code at the edge](user-code-at-the-edge.md)), Spindle sets no time limit on a pattern.
17. `getFileStats` counts file rows, directory rows other than the root, and the sum of file sizes, in one query.
18. `getFileThumbnail` returns `null`. Spindle has no image decoder, and this method alone does not earn a dependency. The package documents `null` as "not available".

## 5. Attachments that are new files

19. A `ToolAttachment` returned by a tool, or by a result hook, is stored at `/attachments/<uuid>`. The path never carries the attachment's name, because the name is user text that redaction may change, and a path is not redacted. The file record's `name` is the UUID. The message stores an `AttachmentRef` whose `id` is the file's content id, with its path, the attachment's redacted `name`, its `mimeType` (`application/octet-stream` when it holds a secret, for the file record too), the decoded size, and `width` and `height` when given. The package's documentation says new attachments go under `/attachments/`.
20. `storedResult` returns the message and a list of pending files. `commitMessage` passes them to `MessageStore.insertMessage`, which writes (inside its transaction, after `before_create_message` has run) each pending file whose path a final stored attachment still names. The path identifies the pending file.
    - For a reference naming a pending path, the store rewrites `id`, `size`, `mimeType`, `width`, and `height` from that file because they describe bytes the runtime holds (just as `parent_id` and `depth` are runtime-owned). A hook may change `name` and `description`, drop the reference, or point it at a different path. Pending files named by no final reference are never written.
    - Every other reference added by a message or queue entry must name a file (not a directory) in the writing thread's tree. The store checks it in the same transaction, rewrites `id`, `size`, `mimeType`, `width`, and `height` from the file's row (replacing `mimeType` with `application/octet-stream` when it holds a secret under rule 19), and keeps `name` and `description`. A missing path or directory refuses with `FileRefused` naming the path: a tool result is stored again as an error without that reference (rule 21), `queueMessage` rejects, and any other write fails with the error.
    - A queued message's reference carried unchanged on delivery is not rechecked (rule 25), and each reference on the queue row exempts at most one identical reference so any duplicate copy is treated as new.
    - One helper, `pendingFiles` in `store/FileStore.ts`, enforces all of these rules across message writes, delivery, `queueMessage`, human sends, crossings, and recovery repair. It starts from the writer's live secret set (the thread's set, the human send's effective set including supervisor defaults, or the crossing classification of [subagents rule 50](subagents.md)) and adds every value the writing thread currently classifies in the write transaction via `classifiedAt`, so stale writers still catch newly classified values. It checks both the canonical path to keep and the path as written, dropping any reference whose path holds a secret with rule 19's note, and applies rule 19's MIME replacement to every file row.
    - A blocking child's answer is not a stored row of the parent's message, so its references are new on the tool result. Live completion and crash recovery both check them, producing the same error result under rule 21 if a copy is missing.
21. Invalid base64 (`Base64.decode` from `effect/encoding`), new bytes exceeding the 256 MiB transaction limit, or a store refusal that leaves the database writable (such as `/attachments` already being a file) turn the result into an error. The attempted transaction rolls back, and `commitMessage` in `messages.ts` stores the prepared message again without the files (so `before_create_message` hooks never run twice), keeping the tool's text and noting which file failed and why. A crash or full disk is a storage error, not a refusal, and fails the step.
22. `invokeTool` from a tool returns the callee's `ToolAttachment` entries to the calling tool unchanged and writes nothing, because no message is stored. If the calling tool returns them, rule 19 applies to its result.
23. `queueMessage` accepts `ToolAttachment` entries under rules 19 and 21. `ThreadSupervisor.admit` passes pending files alongside the queue entry to `RunStore.admit`, which writes them in the queue insert's transaction. The queue payload holds references only (checked under rule 20), so a reference whose path holds a secret never reaches the queue row. Invalid data rejects the call and writes nothing.
24. `initAttachmentsProperty` resolves each path through the store, building a reference from the file's record. A missing path or directory returns an error naming the path: an error `ToolResult` for a nested prompt, or a refused handoff in `execution/handoff.ts` before `setAgent` so the thread keeps its owner.
25. Stored history keeps references as written. Moving, deleting, or replacing a file leaves earlier message references intact. A queued message keeps the references checked at admission, and delivery carries them under rule 20.

## 6. Images in requests

26. Assembly turns an attachment into an image part only when all of these hold:
    - The model's `capabilities.supportsImages` is `true` (Models section 5.3 defaults to `false`).
    - The `mimeType` starts with `image/`.
    - The message is among the newest `recentImageThreshold` messages of the history returned by `filter_messages` (default 10). Every row counts toward that window, including rows this side does not see or sends without images.
    - The file at the reference's path still has the content ID matching `ref.id`. Replacing a file with different bytes of the same length therefore falls back to the description.
    - The file record (not just the reference) has a MIME type of `image/png`, `image/jpeg`, `image/gif`, or `image/webp` (the formats chat completions vision endpoints share), and the part takes that type.
    - The file holds between 1 byte and 5 MiB, and total images in one request hold at most 20 MiB, filled newest first. An empty or oversized file keeps its description so it does not cause repeated endpoint rejections until it ages out.

    The image part is `{ type: 'image', data, mediaType }` with base64 bytes. Rules 26 to 29 govern this conversion only. Parts added later by `prefilter_llm_history` skip this conversion (so `supportsImages` and `recentImageThreshold` do not filter them), but still pass the [final check](secrets.md#3-the-final-check-at-the-end-of-assembly), which redacts secrets in every part.
27. Every other attachment keeps its text description, matching Prompts section 7 for older images. A non-image file never becomes a `file` part because no model capability declares support for one.
28. A message in the user perspective gets its text, then each attachment's description, then image parts. A message in the assistant perspective keeps text and descriptions only, because `@standardagents/spec` types assistant content as a string. That leaves Prompts section 7's first rule partial for assistant-perspective messages.
29. A tool result keeps its content, including the error envelope that `llm-history.ts` turns into `tool_status: "error"`. Its image parts stay in its tool message through `prefilter_llm_history` as content parts. After the last hook and before the final check, assembly moves the image parts of each run of tool messages into one `user` message directly after the run, labelled by tool call. Every provider, `observe`, and `--dump-requests` receive only the package's message types, no tool message holds an image part, and no message sits between a call and any of its results. A provider called directly with an image part in a tool message still sends `[image content]`.
30. Assembly reads image bytes in one query. It joins distinct selected `(path, content_id)` pairs to `files` on thread, path, and content ID, applies rule 26's type and size checks from the file record, and joins `file_chunks` in order. The query runs only when at least one reference passes the first three tests of rule 26, and reads at most `recentImageThreshold` messages' images.
31. `execution/llm-history.ts` passes `image` part data through without redaction. The payload of a `data:` URL in an `image_url` part passes through the same way, with only the URL's header redacted. Projection, wire encoding, and `--dump-requests` match `data:` case-insensitively. Spindle never searches for secrets inside base64 payloads.
32. `--dump-requests` prints an image part's `data` and any `data:` URL payload as `<N bytes>` instead of raw base64.

## 7. Decisions the spec leaves open

### Decided by the operator on 2026-11-29

1. **Cross-thread copies.** A copy adds a file record that refers to the same immutable content. Only a parent consumes the attachment paths in a session stop or failure payload.
2. **Images.** PNG, JPEG, GIF, and WebP attachments can become image parts. Other types keep their text descriptions.
3. **Thumbnails.** `getFileThumbnail` returns `null`.
4. **A limit of 256 MiB of new bytes per transaction.** The limit is Spindle's, not the spec's.
5. **No images in the assistant perspective.** The package types assistant content as a string, so an image attached to a message in the assistant perspective stays a description. `infrastructure:runtime:a3bd2fbf` and `specification:prompts:49f402d9` stay partial for that case.

### Decided by the operator on 2026-12-07

1. **Refusal kinds.** An argument problem throws `InvalidArguments` before the tree is read: a value of the wrong type, a detached buffer, a malformed path, name, or search pattern, the root where a call would change it, an empty `mimeType`, or a bad `width` or `height`. A refusal the tree decides throws `FileRefused`: missing, exists, not empty, a file in the way, a directory where bytes are wanted, or changed while read.
2. **A move keeps timestamps.** `moveFile` and `renameFile` keep `createdAt` and `updatedAt`.
3. **A move counts as a change for an open stream,** even when the file, or another copy of its bytes, ends up back at the stream's path.
4. **Paths are byte-exact.** `é` and `e` followed by a combining accent are two names, as are `A` and `a`. Spindle does not normalize Unicode or fold case.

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
