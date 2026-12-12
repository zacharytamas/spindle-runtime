# Operating Spindle

The examples use a POSIX shell, the compiled CLI from the [quickstart](../README.md) and SQLite's `sqlite3` command. Run them on the machine that owns the database. Set `cli`, `project` and `db` to absolute paths for the CLI entry point, the project containing `agents/` and the database. Use the same project path across deployments. Spindle records the canonical root when it binds a database. Switching a symlink to a different checkout changes that root.

## Before starting

- Configure exactly one of `SPINDLE_ENCRYPTION_KEY_FILE` and `SPINDLE_ENCRYPTION_KEY`. Keep the original key available to the server, maintenance commands and restore operator. Store its backup separately. A new random key cannot open an existing database.
- Protect the entire database and its backups. Spindle seals thread environment values and secret classifications. Other records, including messages, can contain sensitive text.
- Validate the intended definitions before opening the database. The loader runs project code. Use a trusted checkout with its dependencies installed.
- Run one server per database. Keep the loopback binding behind a TLS proxy for remote clients. Configure the proxy for WebSocket upgrades as well as HTTP.

```sh
node "$cli" --version
node "$cli" validate "$project" --list
```

If the project uses generated types, run `node "$cli" types "$project" --check` before deployment. The generated registry narrows project names. It does not supply package declarations for the runtime's own exports.

## Back up and rehearse an upgrade

1. Drain traffic, stop the server cleanly and let CLI writers finish. Record the runtime revision, project revision, dependency lockfile, canonical project path and a known thread ID. Set `thread` to that ID. Keep the earlier build available.
2. Choose a new private backup directory outside the project. From that directory, capture a consistent database with SQLite's backup command. Copying only a live main file can omit committed writes still in the write-ahead log.

```sh
umask 077
sqlite3 -readonly "$db" '.backup before.sqlite'
sqlite3 -readonly before.sqlite 'PRAGMA integrity_check; PRAGMA foreign_key_check;'
```

The only output from the checks should be `ok`. Stop if either command fails or foreign-key violations appear. Protect this snapshot from changes. Keep a separate copy for every rehearsal.

3. From the backup directory, make a disposable copy. Use the candidate CLI and the original encryption settings. Opening the copy can apply migrations. Check an existing thread and the skill library.

```sh
sqlite3 -readonly before.sqlite '.backup rehearsal.sqlite'
node "$cli" status "$thread" --db "$PWD/rehearsal.sqlite"
node "$cli" skill list --local --db "$PWD/rehearsal.sqlite"
sqlite3 -readonly rehearsal.sqlite 'PRAGMA integrity_check; PRAGMA foreign_key_check;'
```

4. Verify history and a follow-up send in an isolated test project with a controlled provider. A server can resume scheduled work and a send can invoke tools. Keep the rehearsal isolated from production services. Rehearse restoration with the prior build on another fresh copy of the original snapshot.
5. Start the candidate on the intended file only after those checks succeed. Verify the listening address, project, thread status and a known client read before admitting traffic.

```sh
node "$cli" serve "$project" --db "$db" --host 127.0.0.1 --port 3000
```

For rollback, stop all writers, preserve the failed database and its sidecar files for diagnosis, then restore the pre-upgrade snapshot to a fresh file path. Use the original key, project root and prior runtime. Never pair an old snapshot with newer sidecar files. Writes accepted after the snapshot need separate reconciliation before cutover.

## Recover a stopped execution

Set `thread` to the affected ID. Check the server and process status first. While the server owns the database, it manages recovery and refuses manual recovery. With the server stopped, a status read can itself settle a run whose process disappeared.

```sh
node "$cli" status "$thread" --db "$db"
```

If the status still shows a lost holder, use ordinary recovery and read it back.

```sh
node "$cli" recover "$thread" --db "$db"
node "$cli" status "$thread" --db "$db"
```

A recovered run reports `failed execution_lost`. Inspect the queue and reconcile external tool effects before sending another message. A subsequent send can continue from durable history. Recovery does not undo external actions. If the holder appears alive, investigate it before considering `--force`. Forcing recovery fences the old writer. The separate `--discard-failed` option removes a specific failed delivery and can lose work.

See [server admission and storage](design/server.md), [execution ownership](design/thread-ownership.md) and [client access and streams](design/client-api.md).
