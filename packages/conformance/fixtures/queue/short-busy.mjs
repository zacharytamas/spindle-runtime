// Shortens SQLite's default 5s busy_timeout in disposable lock-contention test processes.
const ms = Number(process.env.SPINDLE_BUSY_TIMEOUT_MS ?? 200)
const bun = process.versions.bun !== undefined
const proto = bun
  ? (await import("bun:sqlite")).Database.prototype
  : (await import("node:sqlite")).DatabaseSync.prototype
const method = bun ? "run" : "exec"
const original = proto[method]
proto[method] = function runShortBusy(sql, ...args) {
  if (typeof sql === "string") {
    const match = /^\s*PRAGMA\s+busy_timeout\s*=\s*(?<n>\d+)\s*;?\s*$/iu.exec(sql)
    if (match && Number(match.groups?.n) > ms) {
      return original.call(this, `PRAGMA busy_timeout = ${ms};`, ...args)
    }
  }
  return original.call(this, sql, ...args)
}
