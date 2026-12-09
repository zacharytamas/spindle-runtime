"""Count SQLite VM instructions in the reads captured from one first-page request."""
import json
import sqlite3
import sys

database, reads = sys.argv[1:]
connection = sqlite3.connect(database)
connection.execute("PRAGMA query_only = ON")
steps = 0


def tick():
    global steps
    steps += 1
    return 0


def binding(value):
    if "bytes" in value:
        return bytes(value["bytes"])
    return int(value["integer"])


connection.set_progress_handler(tick, 1)
for statement, bindings in json.loads(reads, object_hook=binding):
    connection.execute(statement, bindings).fetchall()
print(steps)
