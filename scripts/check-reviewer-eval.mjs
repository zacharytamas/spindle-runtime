import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"

const plan = JSON.parse(execFileSync(process.execPath, ["scripts/reviewer-matrix.mjs"], { encoding: "utf8" }))
const verdicts = JSON.parse(
  execFileSync(process.execPath, ["scripts/reviewer-matrix.mjs", "--verdicts"], { encoding: "utf8" }),
)
assert.equal(verdicts.length, 72)
assert.equal(new Set(verdicts.map(({ target, arm, repeat }) => `${target}:${arm}:${repeat}`)).size, 72)
assert.ok(verdicts.every((job) => job.policy === "correctness"))
assert.equal(plan.length, 48)
assert.equal(new Set(plan.map(({ target, policy, repeat }) => `${target}:${policy}:${repeat}`)).size, 48)
for (const policy of ["default", "correctness", "pair", "all"]) {
  assert.equal(plan.filter((job) => job.policy === policy).length, 12)
}

const run = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, ["scripts/reviewer-eval.mjs", ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    }),
  )

for (const target of ["docs", "refactor", "existing", "rename"]) {
  const control = run(target, "correctness")
  const treatment = run(target, "correctness", "--calibrated")
  assert.equal(treatment.arm, "calibrated")
  assert.equal(control.tree, treatment.tree)
  assert.equal(treatment.requests, 0)
}
for (const [policy, count] of Object.entries({ default: 0, correctness: 1, pair: 2, all: 5 })) {
  const result = run("invoice", policy)
  assert.deepEqual(result.required, ["correctness", "tests", "structure", "concurrency", "security"].slice(0, count))
  assert.equal(result.requests, 0)
  assert.equal(result.tree, "62a248a002bc288e2ab78ba476ce1b6fcd375eac")
}
