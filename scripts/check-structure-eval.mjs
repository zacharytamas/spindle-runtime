import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"

const preview = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, ["scripts/structure-eval.mjs", ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    }),
  )
const plan = preview()
assert.equal(preview("--repairs").length, 8)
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

// Audit the model-visible sequence separately from scoring the quality of the questions.
const [directory] = process.argv.slice(2)
if (directory) {
  for (const { target, arm } of plan) {
    const row = JSON.parse(readFileSync(path.join(directory, `${target}.${arm}.json`), "utf8"))
    assert.equal(row.result.status, "complete")
    if (arm === "skill") {
      continue
    }
    assert.ok(row.result.reviewed.methodologies.includes("structure"))
    const assessment = row.steps.findIndex((s) => s.assessment)
    const reply = row.steps.findIndex((s) => s.hasReply)
    assert.ok(assessment !== -1)
    if (row.result.interview.length) {
      const asked = row.steps.findIndex((s) => s.tools.includes("ask_host"))
      assert.ok(assessment <= asked && asked < reply, `${target} ${arm}: check assessment, question and reply order`)
    } else {
      assert.equal(reply, -1)
    }
  }
}
