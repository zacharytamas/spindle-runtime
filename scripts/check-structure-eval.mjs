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
const factorial = preview("--factorial")
assert.equal(preview("--checkpoint").length, 20)
assert.equal(preview("--holdout").length, 32)
assert.equal(preview("--authors").length, 36)
assert.equal(preview("--followup").length, 24)
assert.equal(preview("--shipped").length, 12)
for (const [family, kinds] of [
  ["arrays", ["free", "literal", "derived"]],
  ["events", ["free", "fixed", "importable"]],
]) {
  const ids = kinds.map((kind) => preview(`${family}-${kind}`, "checkpoint", "--followup"))
  assert.equal(new Set(ids.map((t) => `${t.parent}:${t.tree}`)).size, 1)
}
const free = preview("arrays-free", "checkpoint", "--holdout")
const bound = preview("arrays-bound", "checkpoint", "--holdout")
assert.equal(free.tree, bound.tree)
assert.equal(free.parent, bound.parent)
assert.equal(factorial.length, 80)
assert.equal(new Set(factorial.map((j) => `${j.target}:${j.arm}:${j.repeat}`)).size, 80)
for (const name of ["reuse", "wrappers", "scattered", "states", "bridge"]) {
  const a = preview(`${name}-free`, "both", "--factorial")
  const b = preview(`${name}-bound`, "both", "--factorial")
  assert.equal(a.tree, b.tree)
  assert.equal(a.parent, b.parent)
  assert.equal(a.requests + b.requests, 0)
}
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
  const mode = process.argv.at(3)
  const schedule = mode ? preview(mode) : plan
  // structure-eval names files with a repeat suffix only for the repeated schedules.
  const repeated = mode !== undefined && mode !== "--repairs"
  const identities = new Map()
  for (const { target, arm, repeat } of schedule) {
    const row = JSON.parse(
      readFileSync(path.join(directory, `${target}.${arm}${repeated ? `.${repeat}` : ""}.json`), "utf8"),
    )
    assert.equal(row.arm, arm)
    assert.equal(row.target, target)
    if (repeated) {
      const [family] = target.split("-")
      const identity = `${row.parent}:${row.tree}`
      assert.equal(identities.get(family) ?? identity, identity)
      identities.set(family, identity)
    }
    assert.equal(row.result.status, "complete")
    if (arm === "skill") {
      continue
    }
    assert.ok(row.result.reviewed.methodologies.includes("structure"))
    assert.equal(row.result.reviewed.coverage.inspected, row.result.reviewed.coverage.readable)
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
