// Print the planned trials unless --live is explicit. Raw results stay in a fresh private directory.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const policies = ["default", "correctness", "pair", "all"]
const targets = ["quotes", "stat", "temp", "delivery", "answers", "quotes-fixed"]
const verdicts = process.argv.includes("--verdicts")
const jobs = []
const fixtures = [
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
if (verdicts) {
  for (const repeat of [1, 2, 3]) {
    for (const [index, target] of fixtures.entries()) {
      const arms = (index + repeat) % 2 === 0 ? ["control", "calibrated"] : ["calibrated", "control"]
      for (const arm of arms) {
        jobs.push({ target, policy: "correctness", repeat, arm })
      }
    }
  }
}
for (const repeat of verdicts ? [] : [1, 2]) {
  for (const [index, target] of targets.entries()) {
    for (let slot = 0; slot < policies.length; slot++) {
      const policy = policies[(slot + index + 2 * repeat) % policies.length]
      jobs.push({ target, policy, repeat })
    }
  }
}

const worker = async (directory) => {
  while (jobs.length > 0) {
    const { target, policy, repeat, arm } = jobs.shift()
    const file = path.join(directory, `${target}.${arm ?? policy}.${repeat}.json`)
    const runner = path.join(import.meta.dirname, "reviewer-eval.mjs")
    const child = spawn(
      process.execPath,
      [runner, target, policy, ...(arm === "calibrated" ? ["--calibrated"] : []), "--live"],
      { stdio: ["ignore", "pipe", "inherit"] },
    )
    const closed = once(child, "close")
    let body = ""
    child.stdout.setEncoding("utf8")
    for await (const chunk of child.stdout) {
      body += chunk
    }
    const [code] = await closed
    if (code !== 0) {
      jobs.length = 0
      throw new Error(`Trial failed: ${file}`)
    }
    const trial = JSON.parse(body)
    writeFileSync(file, body, { mode: 0o600 })
    if (trial.error?.startsWith("HTTP") || trial.error?.startsWith("Expected verdict")) {
      jobs.length = 0
      throw new Error(`Provider failed: ${trial.error}`)
    }
  }
}

if (["--live", "--verdicts --live"].includes(process.argv.slice(2).join(" "))) {
  if (!process.env.EVAL_API_KEY) {
    throw new Error("Set EVAL_API_KEY before requesting live trials")
  }
  const directory = mkdtempSync(path.join(tmpdir(), "spindle-matrix-"))
  process.stdout.write(`${directory}\n`)
  await Promise.all(Array.from({ length: 4 }, () => worker(directory)))
} else {
  process.stdout.write(`${JSON.stringify(jobs)}\n`)
}
