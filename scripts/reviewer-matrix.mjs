// Print the planned trials unless --live is explicit. Raw results stay in a fresh private directory.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const policies = ["default", "correctness", "pair", "all"]
const targets = ["quotes", "stat", "temp", "delivery", "answers", "quotes-fixed"]
const jobs = []
for (const repeat of [1, 2]) {
  for (const [index, target] of targets.entries()) {
    for (let slot = 0; slot < policies.length; slot++) {
      const policy = policies[(slot + index + 2 * repeat) % policies.length]
      jobs.push({ target, policy, repeat })
    }
  }
}

const worker = async (directory) => {
  while (jobs.length > 0) {
    const { target, policy, repeat } = jobs.shift()
    const file = path.join(directory, `${target}.${policy}.${repeat}.json`)
    const runner = path.join(import.meta.dirname, "reviewer-eval.mjs")
    const child = spawn(process.execPath, [runner, target, policy, "--live"], { stdio: ["ignore", "pipe", "inherit"] })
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
    if (trial.error?.startsWith("HTTP")) {
      jobs.length = 0
      throw new Error(`Provider failed: ${trial.error}`)
    }
  }
}

if (process.argv.length === 3 && process.argv[2] === "--live") {
  if (!process.env.EVAL_API_KEY) {
    throw new Error("Set EVAL_API_KEY before requesting live trials")
  }
  const directory = mkdtempSync(path.join(tmpdir(), "spindle-matrix-"))
  process.stdout.write(`${directory}\n`)
  await Promise.all(Array.from({ length: 4 }, () => worker(directory)))
} else {
  process.stdout.write(`${JSON.stringify(jobs)}\n`)
}
