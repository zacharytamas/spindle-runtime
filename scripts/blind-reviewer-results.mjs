// Redirect stdout to the grader. Keep the key with the private trials until scoring is locked.
import assert from "node:assert/strict"
import { randomInt } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const [directory] = process.argv.slice(2)
const cases = [
  "quotes",
  "temp",
  "delivery",
  "answers",
  "quotes-fixed",
  "invoice",
  "temp-fixed",
  "delivery-fixed",
  "docs",
  "refactor",
  "existing",
  "rename",
]
const rows = []
for (const target of cases) {
  const trees = new Set()
  for (const arm of ["control", "calibrated"]) {
    for (const repeat of [1, 2, 3]) {
      const file = `${target}.${arm}.${repeat}.json`
      const data = JSON.parse(readFileSync(path.join(directory, file), "utf8"))
      assert.equal(data.target, target)
      assert.equal(data.arm, arm)
      assert.equal(data.policy, "correctness")
      assert.equal(data.model, "claude-opus-5-5")
      trees.add(data.tree)
      const findings = (data.result.findings ?? []).map(({ title, claim, location, evidence }) => ({
        title,
        claim,
        location,
        evidence,
      }))
      rows.push({ file, target, findings })
    }
  }
  assert.equal(trees.size, 1)
}
for (let n = rows.length; n > 1; n--) {
  const i = randomInt(n)
  const item = rows[i]
  rows[i] = rows[n - 1]
  rows[n - 1] = item
}
writeFileSync(path.join(directory, "grading-key.json"), JSON.stringify(rows.map((r) => r.file)), {
  flag: "wx",
  mode: 0o600,
})
for (const [index, { target, findings }] of rows.entries()) {
  process.stdout.write(`${JSON.stringify({ id: index + 1, target, findings })}\n`)
}
