# Durable threads

With `--db`, a thread lives in a SQLite file: a user can start it with `run`, inspect it with `status`, add messages with `send`, and resume it interactively with `chat --thread`.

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

## Driving it with run.sh

Preconditions:

- `$S/up.sh $id cli` printed `ready mode=cli …`. The run supplies the encryption key file the database needs.
- `db=$R/state/cli.sqlite`, which does not exist yet.

- **Create.** Run `$S/run.sh $id durable-create spindle run assistant --dir $F --db $db --script $F/scripts/two-tools.json -m "Save color as blue"`. `exit 0`. Set `t=$(awk '/^spindle: thread / {print $3; exit}' $R/evidence/durable-create.err)`.
- **Status.** Run `$S/run.sh $id durable-status spindle status $t --db $db`. `exit 0`. stdout line 1 is `idle stop_on_response since <ISO time> (<microseconds>)`, line 2 is `queued 0`.
- **Send.** Run `$S/run.sh $id durable-send spindle send $t --dir $F --db $db --script $F/scripts/text-reply.json -m "Anything else?"`. `exit 0`. stdout `Hello! How can I help?`. stderr is `spindle: thread <same id>` then `spindle: idle (stop_on_response) after 1 step, thread <same id>`.
- **Chat resume.** Run `printf 'more\n' | $S/run.sh $id durable-chat spindle chat assistant --dir $F --db $db --thread $t --script $F/scripts/text-reply.json`. `exit 0`. Output shows `> more`, `Hello! How can I help?`, and `spindle: resume with spindle chat assistant --thread <id> --db <db> --dir <fixture>`.
- **Missing thread.** Run `$S/run.sh $id durable-missing spindle status nope --db $db`. `exit 1`, stderr `spindle: no thread nope in <db>`.
- **Second view.** The `durable-status` capture is the stored-state proof for create; rerun status under a new label after send to show the later time. Capture it before `down.sh`, which deletes the database and key.

## Gotchas

- `status` is not read-only. It first settles a running execution whose process is gone, rewriting it to `failed` / `execution_lost`. When the stored state itself is under investigation, record it some other way first.
- A file database needs exactly one of `SPINDLE_ENCRYPTION_KEY_FILE` and `SPINDLE_ENCRYPTION_KEY`; `run.sh` sets the file. The key seals thread environment values and secret classifications, not message content.
- `status` reads a database that `spindle serve` holds, but `send` on it exits `1` with `spindle: the server in process <pid>, started <time>, holds this database. Use its HTTP routes, or stop that server first.` Use a separate file for CLI journeys.
- Typed `chat` lines over 1,024 bytes never arrive on macOS. Pipe input instead.
- `--script` is per process: each `send` or `chat` restarts at the script's first response.
