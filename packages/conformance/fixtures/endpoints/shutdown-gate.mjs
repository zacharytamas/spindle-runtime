// Loaded only in disposable serve processes. As lease-gate.mjs does, wrap the native statement execution (Bun reuses
// statement objects). Once the test writes shutdown-arm, serve pauses at the read just before its holder's release, whose
// BEGIN IMMEDIATE would wait on a test's lock, then before its first read after that release. The file handshake orders
// the processes; the deadline only bounds a failed test.
import { existsSync, writeFileSync } from "node:fs"
import path from "node:path"

const file = (name) => path.join(process.env.SPINDLE_GATE_DIR, name)
const bun = process.versions.bun !== undefined
const proto = bun
  ? (await import("bun:sqlite")).Database.prototype
  : (await import("node:sqlite")).DatabaseSync.prototype
const method = bun ? "query" : "prepare"
const prepare = proto[method]
const seen = new WeakSet()
const gates = [
  { name: "check", sql: /^\s*SELECT id FROM threads WHERE run_state = 'running' AND holder_id = /iu },
  { name: "verify", sql: /^\s*SELECT 1 FROM holders WHERE id = /iu },
]
let next = 0

const pause = (name) => {
  writeFileSync(file(`${name}-ready`), "")
  const deadline = performance.now() + 20_000
  const word = new Int32Array(new SharedArrayBuffer(4))
  while (!existsSync(file(`${name}-resume`))) {
    if (performance.now() > deadline) {
      throw new Error(`shutdown fixture timed out at ${name}`)
    }
    Atomics.wait(word, 0, 0, 10)
  }
}

proto[method] = function prepareStatement(sql, ...args) {
  const statement = prepare.call(this, sql, ...args)
  if (seen.has(statement) || !gates.some((gate) => gate.sql.test(sql))) {
    return statement
  }
  seen.add(statement)
  const all = statement.all.bind(statement)
  statement.all = (...params) => {
    const gate = gates[next]
    if (gate?.sql.test(sql) && existsSync(file("shutdown-arm"))) {
      next++
      pause(gate.name)
    }
    return all(...params)
  }
  return statement
}
