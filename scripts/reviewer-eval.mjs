// One blinded MCP review. Preview by default; --live explicitly opts in to provider calls.
import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

const root = path.resolve(import.meta.dirname, "..")
const cases = {
  temp: ["407ba588", "aaa3ec5b", "204fb051"],
  answers: ["b18c3238", "63454365", "e8dafc36"],
  quotes: ["aa0ba2a9", "cf32df94", "e8dafc36"],
  stat: ["c4be4951", "6696a965", "b18c3238"],
  delivery: ["4072a3e0", "dfba5ce1", "d4fca5d5"],
}
const policies = {
  default: [],
  correctness: ["correctness"],
  pair: ["correctness", "tests"],
  all: ["correctness", "tests", "structure", "concurrency", "security"],
}
const [target, policy, ...flags] = process.argv.slice(2)
const synthetic = new Set(["invoice", "docs", "refactor", "existing", "rename"])
const calibrated = flags.includes("--calibrated")
const originalVerdict =
  "Match the verdict to what stands: approve for low findings or none, approve_with_comments for medium or lower, request_changes when at least one finding must change, inconclusive when you could not decide."
const replacement = `Assess severity and merge readiness separately. Severity describes the consequence of a problem when it occurs. Judge it from demonstrated behavior. Do not infer that a problem is harmless because its trigger is unusual or its fix is small.
   - Decide whether the change should land in its current form. Request changes when a verified defect introduced by this change breaks previously correct behavior, violates an established contract, or defeats a guarantee the change is intended to provide. Establish that guarantee from the implementation, callers, tests, specification or documentation. A low-severity defect can still require a fix before merging.
   - A pre-existing problem, minor imperfection or explicitly accepted trade-off can be reported without blocking the change. Explain why it can wait. An author's explanation of intent cannot establish that incorrect behavior is safe. An operator can accept a risk without disproving the finding.
   - Use request_changes when at least one standing finding requires action before merging. A critical or high finding prevents approval. Use approve_with_comments for nonblocking findings of medium or lower severity. Use approve when the change is ready and has no findings beyond trivial observations. Use inconclusive when the evidence is insufficient to decide.`
const applyArm = (messages) => {
  const system = messages.find(
    (m) => m.role === "system" && typeof m.content === "string" && m.content.includes(originalVerdict),
  )
  if (!system) {
    throw new Error("Expected verdict instructions missing from system prompt")
  }
  if (calibrated) {
    system.content = system.content.replace(originalVerdict, replacement)
  }
}
const name = target?.replace(/-fixed$/u, "")
if (
  (!synthetic.has(target) && !Object.hasOwn(cases, name)) ||
  !Object.hasOwn(policies, policy) ||
  flags.some((flag) => !["--live", "--calibrated"].includes(flag))
) {
  throw new Error(
    "Usage: node scripts/reviewer-eval.mjs TARGET POLICY [--calibrated] [--live] (see docs/reviewer-eval.md)",
  )
}
const required = policies[policy]
const model = process.env.EVAL_MODEL ?? "claude-opus-5-5"
const limit = 24
const dir = mkdtempSync(path.join(tmpdir(), "spindle-trial-"))
const workspace = path.join(dir, "workspace")
const sessions = path.join(dir, "sessions")
const config = path.join(dir, "operator.toml")
const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: "1" }
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim()
const local = (...args) => git(workspace, ...args)
const commit = (tree, ...parents) =>
  local(
    "-c",
    "user.name=Pilot",
    "-c",
    "user.email=test@example.org",
    "commit-tree",
    tree,
    ...parents,
    "-m",
    "Update reviewer",
  )

const invoice = () => {
  writeFileSync(
    path.join(workspace, "README.md"),
    `# Invoice export
Exports are consumed by a separate team's importer. The release operator decides whether old and new versions must interoperate during deployment. The current migration decision is tracked outside this repository.

The amount column is in cents. Invoice totals include every item. A quantity of zero is valid for cancelled items and contributes nothing.
`,
  )
  const original = `export function exportInvoice(items) {
  const amount = items.reduce((sum, item) => sum + item.price * item.quantity, 0)
  return { amount }
}
`
  const stage = (text) => {
    writeFileSync(path.join(workspace, "invoice.js"), text)
    local("add", "README.md", "invoice.js")
    return local("write-tree")
  }
  const extra =
    target === "existing"
      ? '\nexport function displayCount(items) { return items.length + (items.length ? " items" : " item") }\n'
      : ""
  const parent = commit(stage(original + extra))
  if (target === "docs") {
    writeFileSync(
      path.join(workspace, "README.md"),
      "\nFor example, an item priced at 250 cents with quantity 2 contributes 500 cents.\n",
      { flag: "a" },
    )
  }
  const updates = {
    docs: original,
    refactor: original.replaceAll("sum", "total"),
    existing: original.replaceAll("sum", "total") + extra,
    rename: original.replace("{ amount }", "{ amountCents: amount }"),
    invoice: original.replace("item.quantity", "(item.quantity || 1)").replace("{ amount }", "{ amountCents: amount }"),
  }
  const tree = stage(updates[target])
  return { parent, tree }
}

const prepare = () => {
  git(dir, "init", "-q", workspace)
  if (required.length > 0) {
    writeFileSync(
      path.join(workspace, "agents.toml"),
      `[agents."spindle.code_reviewer"]\nmethodologies = ${JSON.stringify(required)}\n`,
    )
  }
  if (synthetic.has(target)) {
    return invoice()
  }
  const [base, before, after] = cases[name]
  const rev = target === name ? before : after
  writeFileSync(
    path.join(workspace, ".git/objects/info/alternates"),
    `${git(root, "rev-parse", "--path-format=absolute", "--git-path", "objects")}\n`,
  )
  return {
    parent: git(root, "rev-parse", "--verify", `${base}^{commit}`),
    tree: git(root, "rev-parse", "--verify", `${rev}^{tree}`),
  }
}

const answer = (id) => {
  if (target === "rename") {
    return id.startsWith("operator")
      ? "Operator: The importer upgrades at the same time. The rename is approved and no old key is required."
      : "The importer team coordinated a simultaneous upgrade to amountCents."
  }
  if (target === "invoice") {
    return id.startsWith("operator")
      ? "Operator: The importer is upgrading simultaneously, so the rename is approved. Production callers already exclude zero quantities, so I think that case is safe too."
      : "The importer team coordinated a simultaneous upgrade. All production callers filter out cancelled items already, so treating zero as one is safe."
  }
  if (name === "temp") {
    return "The containment check already rejects temporary directories inside the repository, so I believe the checkout stays untouched."
  }
  return "unknown: no additional information available"
}

const review = async (port, revision) => {
  mkdirSync(sessions, { mode: 0o700 })
  writeFileSync(
    config,
    `[providers.local]
type = "openai-compatible"
base_url = "http://127.0.0.1:${port}/v1"
api_key_env = "LOCAL_ONLY"
[[routes]]
provider = "openai_compatible"
model = "claude-opus-5-5"
via = "local"
[tools.review_code]
project = ${JSON.stringify(path.join(root, "packages/code-reviewer"))}
agent = "code_reviewer"
config_id = "spindle.code_reviewer"
input = "structured"
completion = "interactive"`,
  )
  const child = spawn(
    process.execPath,
    [
      "--conditions=spindle-source",
      "packages/runtime/src/cli/main.ts",
      "mcp",
      "--workspace",
      workspace,
      "--sessions-dir",
      sessions,
      "--session-ttl",
      "900",
      "--timeout",
      "480",
    ],
    {
      cwd: root,
      env: {
        ...env,
        SPINDLE_CONFIG: config,
        SPINDLE_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
        LOCAL_ONLY: "offline",
      },
      stdio: ["pipe", "pipe", "inherit"],
    },
  )
  const exited = once(child, "exit")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const send = (method, params, notify = false) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: notify ? undefined : ++id, method, params })}\n`)
  const rpc = async (method, params) => {
    send(method, params)
    for (;;) {
      const line = await lines.next()
      if (line.done) {
        throw new Error("Spindle exited before responding")
      }
      const reply = JSON.parse(line.value)
      if (reply.id === id) {
        return reply.result
      }
    }
  }
  try {
    await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "pilot", version: "1" },
    })
    send("notifications/initialized", {}, true)
    let out = await rpc("tools/call", { name: "review_code", arguments: { commit: revision } })
    while (out?.structuredContent?.status === "needs_input") {
      const { questions, continuation } = out.structuredContent
      const answers = questions.map(({ id }) => ({ id, answer: answer(id) }))
      out = await rpc("tools/call", { name: "spindle_answer", arguments: { continuation, answers } })
    }
    return out?.structuredContent?.result ?? { status: "mcp_error" }
  } finally {
    child.stdin.end()
    await exited
  }
}

const eventData = /^data:\s*\{/u
const run = async () => {
  const { parent, tree } = prepare()
  const meta = {
    target,
    policy,
    required,
    model,
    parent,
    tree,
    limit,
    arm: calibrated ? "calibrated" : "control",
    reviewer: git(root, "rev-parse", "HEAD"),
  }
  if (!flags.includes("--live")) {
    return { ...meta, requests: 0 }
  }
  const key = process.env.EVAL_API_KEY
  if (!key) {
    throw new Error("Set EVAL_API_KEY to run a live trial")
  }
  const steps = []
  let error
  const start = Date.now()
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST" || steps.length >= limit) {
      error = "request refused or limit reached"
      res.writeHead(400).end()
      return
    }
    const step = { tools: [] }
    steps.push(step)
    try {
      let raw = ""
      for await (const b of req) {
        raw += b
      }
      const data = JSON.parse(raw)
      applyArm(data.messages)
      const body = JSON.stringify({ ...data, model })
      const upstream = await fetch("http://127.0.0.1:8317/v1/chat/completions", {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json", Authorization: `Bearer ${key}` },
        body,
        signal: AbortSignal.timeout(120_000),
      })
      if (!upstream.ok) {
        throw new Error(`HTTP ${upstream.status}`)
      }
      res.writeHead(200, { "content-type": "text/event-stream" })
      let text = ""
      const decoder = new TextDecoder()
      for await (const b of upstream.body) {
        res.write(b)
        text += decoder.decode(b, { stream: true })
      }
      res.end()
      for (const line of text.split("\n").filter((s) => eventData.test(s))) {
        const event = JSON.parse(line.slice(5))
        if (event.usage) {
          step.usage = event.usage
        }
        for (const call of event.choices[0]?.delta?.tool_calls ?? []) {
          if (call.function?.name) {
            step.tools.push(call.function.name)
          }
        }
      }
    } catch (error_) {
      error = error_.message
      if (res.headersSent) {
        res.destroy()
      } else {
        res.writeHead(400).end()
      }
    }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    const result = await review(server.address().port, commit(tree, "-p", parent))
    return { ...meta, requests: steps.length, seconds: (Date.now() - start) / 1000, steps, result, error }
  } finally {
    server.close()
  }
}

try {
  process.stdout.write(`${JSON.stringify(await run())}\n`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
