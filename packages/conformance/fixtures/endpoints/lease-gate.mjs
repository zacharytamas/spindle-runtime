// Loaded only in disposable CLI processes. As with bootstrap-crash.mjs, wrap the native statement execution
// (Bun reuses statement objects). The file handshake orders the processes; the deadline only bounds a failed test.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const file = (name) => path.join(process.env.SPINDLE_GATE_DIR, name)
const mode = process.env.SPINDLE_LEASE_GATE
const thread = process.env.SPINDLE_LEASE_THREAD
const bun = process.versions.bun !== undefined
const proto = bun
  ? (await import("bun:sqlite")).Database.prototype
  : (await import("node:sqlite")).DatabaseSync.prototype
const method = bun ? "query" : "prepare"
const prepare = proto[method]
const seen = new WeakSet()
let transaction = 0
let stopped = false

const gate = () => {
  if (stopped) {
    return
  }
  stopped = true
  writeFileSync(file(`${mode}-ready`), "")
  const deadline = performance.now() + 20_000
  const word = new Int32Array(new SharedArrayBuffer(4))
  while (!existsSync(file(`${mode}-resume`))) {
    if (performance.now() > deadline) {
      throw new Error(`lease fixture timed out at ${mode}`)
    }
    Atomics.wait(word, 0, 0, 10)
  }
}

proto[method] = function prepareStatement(sql, ...args) {
  const statement = prepare.call(this, sql, ...args)
  const begin = /^\s*BEGIN\b/iu.test(sql)
  const commit = /^\s*COMMIT\b/iu.test(sql)
  const holderInsert = /^\s*INSERT\s+INTO\s+["`]?holders\b/iu.test(sql)
  if (seen.has(statement) || !(begin || commit || holderInsert)) {
    return statement
  }
  seen.add(statement)
  const get = (text, ...params) => prepare.call(this, text).get(...params)
  const state = () => get("SELECT run_state FROM threads WHERE id=?", thread)?.run_state
  const all = statement.all.bind(statement)
  statement.all = (...params) => {
    if (begin) {
      transaction++
      if (mode === "status" && transaction === Number(readFileSync(file("repair-transaction"), "utf8"))) {
        gate()
      }
    }
    const result = all(...params)
    // On an identical copy with no server, discover the transaction which actually settled the run.
    // This also handles an implementation which adds or removes preflight read transactions.
    if (mode === "record" && commit && !stopped && state() === "failed") {
      writeFileSync(file("repair-transaction"), String(transaction))
      stopped = true
    }
    if (mode === "serve" && !stopped && (commit || holderInsert)) {
      const migrated = get("SELECT name FROM sqlite_schema WHERE name='server_lease'")
      // On the pre-lease base the holder insert autocommits. Stop there so status still reaches the behavioral assertion.
      if (migrated ? commit && get("SELECT 1 FROM server_lease") : holderInsert) {
        gate()
      }
    }
    return result
  }
  return statement
}
