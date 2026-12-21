---
name: spindle-agents
description: Run a registered Spindle agent, such as an independent code reviewer, from the shell and tell the user what it is doing while it works. Use when the user asks for a Spindle agent by name, or asks for a review and review_code is registered.
---

# Run a Spindle agent and narrate it

Spindle agents can work for minutes. Run them with `--jsonl` so you can tell the user what is happening. If the same agent is also available as an MCP tool, prefer this command, because MCP progress does not reach you.

## 1. Find the agent

- `spindle tools list` prints the registered aliases.
- `spindle tools describe <alias> --json` prints the input it takes.

## 2. Start it

Run this from the repository the agent should work on, with the input object on stdin.

```sh
export SPINDLE_ENCRYPTION_KEY_FILE="${SPINDLE_ENCRYPTION_KEY_FILE:-$HOME/.local/state/spindle/mcp.key}"
spindle invoke <alias> --jsonl --progress-interval 10 --timeout 1800 \
  --sessions-dir "$HOME/.local/state/spindle/sessions" --session-ttl 86400 \
  --input - <<'JSON'
{"message": "What to do"}
JSON
```

Run it so that you see each line as it arrives.

**Claude Code.** Monitor stops the command it runs when it expires, which can be after 10 minutes, and a stopped run is lost. Keep the run and the watch apart.

1. Start the command with Bash and `run_in_background`, adding `> "$log"` to it, where `log` is a new file in your scratch or temporary directory. Set `timeout` to 1800000.
2. Watch that file with Monitor: `tail -n +1 -f <log> | grep --line-buffered '"type":"progress"'`. If the watch expires first, start it again with `tail -n 0 -f`.
3. When the background command exits, stop the watch and read the `result` line, the last line of the file.

**Codex and others.** Start the command, then poll it every 10 to 20 seconds until it exits. It needs network access and writes to the session directory, so ask to run it outside the sandbox if the sandbox blocks either.

## 3. Read each line

| Line | What to do |
| --- | --- |
| `{"type":"progress","message":"…"}` | Tell the user in one short sentence, such as "The reviewer is reading `src/auth.ts`." When several arrive together, sum them up in one sentence. Do not guess at conclusions. |
| `{"type":"result","ok":true,"text":"…"}` | The final answer. Report it. |
| `{"type":"result","ok":true,"response":{"status":"needs_input",…}}` | The agent has questions. Go to step 4. |
| `{"type":"result","ok":true,"response":{"status":"completed","result":{…}}}` | The final answer. Report it. |
| `{"type":"result","ok":false,"code":"…","message":"…"}` | It failed. Tell the user the message. |

If the command ends with no `result` line, say that it stopped without a result.

## 4. Answer its questions

1. Answer from your own work. If a question is meant for the human, ask the user and pass on their words. If you do not know, say so in the answer.
2. Run the command from step 2 again with the alias `spindle_answer` and one answer for every question ID. Keep the same directory and flags.

   ```json
   {"continuation": "<from the response>", "answers": [{"id": "<question id>", "answer": "…"}]}
   ```

3. **In your next message, tell the user what the agent asked and what you told it.** For example, "The reviewer asked whether `average` must accept an empty list. I told it that callers never pass one." Never write only that the answer was sent, because the user has seen neither the question nor the answer.

Then go back to "Read each line". Do not show the continuation to the user. It works like a password for the conversation. If the reply is lost, send the same continuation and answers again. Do not start over.
