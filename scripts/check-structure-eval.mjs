import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"

const preview = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, ["scripts/structure-eval.mjs", ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    }),
  )
const plan = preview()
assert.equal(plan.length, 40)
assert.equal(new Set(plan.map((j) => `${j.target}:${j.arm}`)).size, 40)
for (const arm of ["skill", "current", "bar", "evidence"]) {
  const a = preview("reuse", arm)
  const b = preview("boundary", arm)
  assert.equal(a.tree, b.tree)
  assert.equal(a.parent, b.parent)
  assert.equal(a.requests, 0)
  assert.equal(b.requests, 0)
}
