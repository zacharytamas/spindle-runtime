# Durable threads

With `--db`, a thread lives in an encrypted SQLite file: a user can start it with `run`, inspect it with `status`, add messages with `send`, and resume it interactively with `chat --thread`.

## Sub-features

- `durable-create` starts a thread in a file database and reports its id.
- `durable-status` prints a stored thread's state, reason, time, and queue count.
- `durable-send` runs one more turn on an existing thread.
- `durable-chat` resumes a thread from piped input and prints a resume command.
- `durable-missing` reports an unknown thread id with a nonzero exit.

## How to get to it (user POV)

- `spindle run <agent> --db <file> …`, then `spindle status <thread> --db <file>`.
- `spindle send <thread> --dir <project> --db <file> -m <message>`.
- `spindle chat <agent> --dir <project> --db <file> --thread <thread>`.

## Driving it with the CLI

Preconditions:

- Baseline from the index, with `env.sh` loaded so `SPINDLE_ENCRYPTION_KEY_FILE` points at the run's key.
- Use `db="$RUN/state/cli.sqlite"`. It does not exist yet. Do not point `--db` at `$RUN/state/server.sqlite`; the server holds that one.

- **Create.** Run `node "$cli" run assistant --dir "$fixture" --db "$db" --script "$fixture/scripts/two-tools.json" -m "Save color as blue" >"$EVIDENCE/durable-run.out" 2>"$EVIDENCE/durable-run.err"`. Exit `0`. Set `t=$(awk '/^spindle: thread / {print $3}' "$EVIDENCE/durable-run.err")`.
- **Status.** Run `node "$cli" status "$t" --db "$db" | tee "$EVIDENCE/durable-status.out"`. Exit `0`. First line `idle stop_on_response since <ISO time> (<microseconds>)`, second line `queued 0`.
- **Send.** Run `node "$cli" send "$t" --dir "$fixture" --db "$db" --script "$fixture/scripts/text-reply.json" -m "Anything else?"`. Exit `0`. stdout `Hello! How can I help?`; stderr `spindle: idle (stop_on_response) after 1 step, thread <same id>`.
- **Chat resume.** Run `printf 'more\n' | node "$cli" chat assistant --dir "$fixture" --db "$db" --thread "$t" --script "$fixture/scripts/text-reply.json"`. Exit `0`. Output shows `> more`, `Hello! How can I help?`, and `spindle: resume with spindle chat assistant --thread <id> --db <db> --dir <fixture>`.
- **Missing thread.** Run `node "$cli" status nope --db "$db"`. Exit `1`, stderr `spindle: no thread nope in <db>`.
- **Proof.** Save the status output before teardown; `down.sh` deletes the database and key.

## Gotchas

- A file database needs exactly one of `SPINDLE_ENCRYPTION_KEY_FILE` and `SPINDLE_ENCRYPTION_KEY`. Losing the key makes the database unreadable, so it is gone after `down.sh`.
- `status` reads a database that `spindle serve` holds, but `send` on it exits `1` with `spindle: the server in process <pid>, started <time>, holds this database. Use its HTTP routes, or stop that server first.` Use a separate file for CLI journeys.
- Typed `chat` lines over 1,024 bytes never arrive on macOS. Pipe input instead.
- `--script` is per process: each `send` or `chat` restarts at the script's first response.
