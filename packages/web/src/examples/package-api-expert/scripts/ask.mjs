import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

const USAGE = "Usage: node scripts/ask.mjs [--agent package_api_expert] [--workspace dir] [--script path] <question>"

const args = process.argv.slice(2)
let agentName = "package_api_expert"
let scriptPath
let workspaceArg
const messageParts = []

const readFlagValue = (flag, index) => {
  const value = args[index + 1]
  if (!value || value.trim().length === 0) {
    console.error(`Missing value for ${flag}.\n${USAGE}`)
    process.exit(1)
  }
  return value
}

for (let index = 0; index < args.length; index += 1) {
  const token = args[index]
  if (token === "--agent") {
    agentName = readFlagValue(token, index)
    index += 1
  } else if (token === "--workspace") {
    workspaceArg = readFlagValue(token, index)
    index += 1
  } else if (token === "--script") {
    scriptPath = path.resolve(readFlagValue(token, index))
    index += 1
  } else {
    messageParts.push(token)
  }
}

const question = messageParts.join(" ").trim()
if (question.length === 0) {
  console.error(USAGE)
  process.exit(1)
}

const projectDir = path.resolve(import.meta.dirname, "..")
const envTarget = process.env.TARGET_REPO?.trim()
const rawTarget = workspaceArg ?? (envTarget && envTarget.length > 0 ? envTarget : process.cwd())
const targetRepo = path.resolve(rawTarget)
if (!existsSync(targetRepo) || !statSync(targetRepo).isDirectory()) {
  console.error(`Target workspace directory does not exist: ${targetRepo}`)
  process.exit(1)
}
const spindleBin = process.env.SPINDLE_BIN ?? "spindle"

const workDir = mkdtempSync(path.join(tmpdir(), "spindle-api-ask-"))
const keyFile = path.join(workDir, "key")
const dbPath = path.join(workDir, "ask.sqlite")
writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 })

const runAsk = () => {
  const cliArgs = ["run", agentName, "--dir", projectDir, "--db", dbPath, "-m", question]
  if (scriptPath) {
    cliArgs.push("--script", scriptPath)
  }
  const env = {
    ...process.env,
    TARGET_REPO: targetRepo,
    SPINDLE_ENCRYPTION_KEY_FILE: keyFile,
  }
  delete env.SPINDLE_ENCRYPTION_KEY

  const proc = spawnSync(spindleBin, cliArgs, { env, encoding: "utf8" })
  const threadMatch = /^spindle: thread (?<threadId>\S+)/mu.exec(proc.stderr ?? "")
  const threadId = threadMatch?.groups?.threadId
  if (proc.status !== 0 || !threadId) {
    console.error(proc.stderr?.trim() || "spindle run failed")
    return proc.status || 1
  }

  let row
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    row = db.prepare("SELECT value FROM kv WHERE thread_id = ? AND key = 'answer'").get(threadId)
  } finally {
    db.close()
  }

  if (!row) {
    console.error("Agent finished without producing a verified answer.")
    return 1
  }

  const answer = JSON.parse(row.value)
  process.stdout.write(`${answer.brief}\n`)
  return 0
}

try {
  process.exitCode = runAsk()
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
