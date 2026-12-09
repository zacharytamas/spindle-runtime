// Loaded only by the disposable serve process. Observe SQLite's native COMMIT on its own connection so a second
// connection, the supervisor and hook callbacks cannot race the kill. Bun caches its prepared COMMIT statement.
import { writeFileSync } from "node:fs"
import path from "node:path"

const boundary = process.env.SPINDLE_TEST_BOOTSTRAP_BOUNDARY
const parent = process.env.SPINDLE_TEST_BOOTSTRAP_PARENT
const request = process.env.SPINDLE_TEST_BOOTSTRAP_ID
const bun = process.versions.bun !== undefined
const prototype = bun
  ? (await import("bun:sqlite")).Database.prototype
  : (await import("node:sqlite")).DatabaseSync.prototype
const method = bun ? "query" : "prepare"
const prepare = prototype[method]
const seen = new WeakSet()
const changed = `SELECT EXISTS(SELECT 1 FROM threads WHERE parent_id = ?)
                      OR EXISTS(SELECT 1 FROM env_requests WHERE id = ? AND status = 'consumed') AS touched`

const die = () => {
  writeFileSync(path.join(process.env.SPINDLE_GATE_DIR, boundary), String(process.pid))
  process.kill(process.pid, "SIGKILL")
}

prototype[method] = function wrapPrepare(sql, ...args) {
  const statement = prepare.call(this, sql, ...args)
  if (sql.trim().toUpperCase() !== "COMMIT" || seen.has(statement)) {
    return statement
  }
  seen.add(statement)
  const all = statement.all.bind(statement)
  statement.all = (...params) => {
    // A fresh child or a consumed request is enough: a split transaction must be visible to the test.
    const { touched } = prepare.call(this, changed).get(parent, request)
    if (touched && boundary === "before-commit") {
      die()
    }
    const result = all(...params)
    if (touched && boundary === "after-commit") {
      die()
    }
    return result
  }
  return statement
}
