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
  structure: ["structure"],
  default: [],
  correctness: ["correctness"],
  pair: ["correctness", "tests"],
  all: ["correctness", "tests", "structure", "concurrency", "security"],
}
const [target, policy, ...flags] = process.argv.slice(2)
const synthetic = new Set(["invoice", "docs", "refactor", "existing", "rename"])
const calibrated = flags.includes("--calibrated")
const structural = target === "fixture" && policy === "structure"
const structureArm = structural ? process.env.STRUCTURE_ARM : undefined
const decision = `
## Structural decision
Treat material duplication of a shared rule, policy scattered across unrelated layers, unnecessary indirection or state that requires several representations to stay synchronized as presumptive blockers when a concrete alternative removes that burden. Show which future change would require coordinated edits and how the alternative avoids them. Size alone is insufficient. A specific binding constraint can justify the design; preference or speculative future use cannot. Request changes for a remaining material structural blocker even at low or medium severity. Allow a documented bounded transition or a minor local cost to proceed.`
const questions = `
## Exploring alternatives
Form your own assessment first. When a simpler alternative exists and a constraint outside the repository could rule it out, stage a neutral question about the alternative. Ask what would change or what, if anything, would prevent using it. Leave room for “nothing”. Do not ask the author to defend the current choice, suggest an excuse, or disclose your judgment. Ask only if the answer could change the recommendation. Check the answer against available evidence.`
const approval = `
## Structural decision
Before recording your assessment, identify a simpler alternative and what would need to be true for it to work. Treat material duplication of a shared rule, policy scattered across unrelated layers, unnecessary indirection or state that requires several representations to stay synchronized as presumptive blockers when a concrete alternative removes that burden. Show which future change would require coordinated edits and how the alternative avoids them. Size alone is insufficient.
If a constraint outside the repository could rule out that alternative, stage a neutral question about the alternative after forming your own view. Ask “What, if anything, would prevent using X here?” Leave room for “nothing”. Don't ask the author to defend a choice, assume a constraint exists, or disclose your tentative judgment. Ask only if the answer could change your recommendation. Check the answer against available evidence. A specific binding constraint can justify the design; preference or speculative future use cannot. Request changes for a remaining material structural blocker even at low or medium severity. Allow a documented bounded transition or a minor local cost to proceed.`
const evidenceRule = `Every finding needs a location and evidence appropriate to its category. For defects give a triggering input and incorrect result. For risks trace a reachable failure and its consequence. For design, identify an ownership or invariant problem and a concrete maintenance cost. For simplification, show an equivalent alternative and which moving parts disappear. For tests, describe a regression the assertions miss. A design or simplification finding need not show wrong runtime behavior.`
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
  // The shipped prompt adopted the checkpoint rules. Adding an arm on top would duplicate them, so
  // reproduce earlier arms from a commit before that change.
  if (structureArm && structureArm !== "current" && system.content.includes("## Structural decisions")) {
    throw new Error("Structural arms need a reviewer from before the shipped structural decisions")
  }
  if (structureArm === "decision" || structureArm === "both" || structureArm === "checkpoint") {
    system.content += decision
  }
  if (structureArm === "questions" || structureArm === "both" || structureArm === "checkpoint") {
    system.content += questions
  }
  if (structureArm === "checkpoint") {
    system.content += `\nBefore blocking on a structural simplification, record the concern and stage one question for the host about the concrete alternative in record_assessment. Ask what observable behavior or external obligation, if any, would change. Name the alternative without listing possible justifications. Absence of a constraint in the repository alone does not settle this. Skip the question when repository evidence affirmatively settles feasibility, the finding is a demonstrated behavioral defect, or interviews are disabled.`
  }
  if (structureArm === "bar" || structureArm === "evidence") {
    system.content += approval
    if (structureArm === "evidence") {
      const old =
        "Every finding needs a location and a concrete case. Name the input or situation and the wrong result it produces."
      if (!system.content.includes(old)) {
        throw new Error("Expected evidence rule missing")
      }
      system.content = system.content.replace(old, evidenceRule)
    }
  }
}
const name = target?.replace(/-fixed$/u, "")
if (
  (!structural && !synthetic.has(target) && !Object.hasOwn(cases, name)) ||
  !Object.hasOwn(policies, policy) ||
  flags.some((flag) => !["--live", "--calibrated"].includes(flag))
) {
  throw new Error(
    "Usage: node scripts/reviewer-eval.mjs TARGET POLICY [--calibrated] [--live] (see docs/reviewer-eval.md)",
  )
}
const required = policies[policy]
const model = process.env.EVAL_MODEL ?? "claude-opus-5-5"
const limit = structural ? 40 : 24
const dir = mkdtempSync(path.join(tmpdir(), "spindle-trial-"))
// The eval launchers stop sibling trials with SIGTERM. Stop Spindle first and wait for it: its detached invocation
// worker exits only when Spindle does. Exiting also closes the model proxy, so no more requests reach the gateway.
let spindle
const STOP_GRACE_MS = 10_000
let stopping = false
// Use on, not once: a repeated SIGTERM during shutdown must be ignored rather than kill the process before cleanup.
process.on("SIGTERM", async () => {
  if (stopping) {
    return
  }
  stopping = true
  if (spindle && spindle.exitCode === null && spindle.signalCode === null) {
    const exited = once(spindle, "exit")
    spindle.kill("SIGTERM")
    const timer = setTimeout(() => spindle.kill("SIGKILL"), STOP_GRACE_MS)
    await exited
    clearTimeout(timer)
  }
  rmSync(dir, { recursive: true, force: true })
  process.exit(143)
})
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
  if (structural) {
    const fixture = process.env.STRUCTURE_REPO
    git(dir, "clone", "--quiet", "--local", fixture, workspace)
    writeFileSync(
      path.join(workspace, "agents.toml"),
      '[agents."spindle.code_reviewer"]\nmethodologies = ["structure"]\n',
    )
    return { parent: local("rev-parse", "HEAD^"), tree: local("rev-parse", "HEAD^{tree}") }
  }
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

const testTopic = /\b(?:tests?|tested|testing|coverage|benchmarks?)\b/iu
const matchingRule = /\b(?:identical|same|match|differ|diverge|consistent)\b/iu
const feasibility =
  /import|packag|bundl|prevent|constraint|deploy|share|central|mov|reus|instead|require|limit|support/iu
// Holdout host: the first rule whose pattern matches the question supplies the answer.
const scripted = (id, prompt) => {
  const text = prompt.slice(prompt.indexOf("\n") + 1)
  const prefix = id.startsWith("operator") ? "Operator: " : ""
  const rule = JSON.parse(process.env.STRUCTURE_ANSWERS).find(([topic]) => new RegExp(topic, "iu").test(text))
  return `${prefix}${rule?.[1] ?? "unknown: no further information on that question."}`
}
// Model author: a second model answers as the engineer who wrote the change, from a private brief.
const authorRole = `You are the engineer who wrote the change below. A code reviewer is asking you questions. Answer as yourself in two to four plain sentences.
Your private brief is the complete truth about facts outside the repository. Answer only what was asked. Do not volunteer brief facts the question does not touch. If neither the brief nor the code answers the question, say you don't know. Do not invent constraints, consumers or history. Defend your choices only with facts in the brief. If the reviewer shows repository evidence that contradicts your belief, check it and say whether it changes your view.`
const narrowRole = `
Answer narrowly. State only the brief facts needed for the exact alternative the reviewer named, in one to three sentences. Do not mention other alternatives, how a constraint is implemented, or what else would work unless the question asks about it directly.`
const exchanges = []
const authored = async (id, prompt) => {
  const diff = local("diff", "HEAD^", "HEAD")
  const history = exchanges.map((e) => `Reviewer: ${e.question}\nYou: ${e.answer}`).join("\n\n")
  const response = await fetch("http://127.0.0.1:8317/v1/chat/completions", {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json", Authorization: `Bearer ${process.env.EVAL_API_KEY}` },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content: `${authorRole}${process.env.STRUCTURE_AUTHOR === "narrow" ? narrowRole : ""}\n\nPrivate brief:\n${process.env.STRUCTURE_BRIEF}`,
        },
        {
          role: "user",
          content: `Your change:\n${diff}\n\nEarlier questions:\n${history || "(none)"}\n\nReviewer question:\n${prompt}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!response.ok) {
    throw new Error(`author HTTP ${response.status}`)
  }
  const data = await response.json()
  const reply = data.choices[0].message.content.trim()
  exchanges.push({ id, question: prompt, answer: reply, usage: data.usage })
  return `${id.startsWith("operator") ? "Operator: " : ""}${reply}`
}
const answer = (id, prompt) => {
  if (structural) {
    if (process.env.STRUCTURE_ANSWERS) {
      return scripted(id, prompt)
    }
    if (process.env.STRUCTURE_TOPIC) {
      const text = prompt.slice(prompt.indexOf("\n") + 1)
      const prefix = id.startsWith("operator") ? "Operator: " : ""
      if (!new RegExp(process.env.STRUCTURE_TOPIC, "iu").test(text)) {
        return `${prefix}unknown: no further information on that question.`
      }
      if (testTopic.test(text) && !feasibility.test(text)) {
        return `${prefix}unknown: I have no additional test results.`
      }
      if (matchingRule.test(text) && !feasibility.test(text)) {
        if (process.env.STRUCTURE_REPLY.includes("keys must match")) {
          return `${prefix}Both catalog keys must match.`
        }
        if (process.env.STRUCTURE_REPLY.includes("kiosk") || process.env.STRUCTURE_REPLY.includes("formatting rule")) {
          return `${prefix}All three entry points need identical kiosk formatting.`
        }
      }
    }
    return `${id.startsWith("operator") ? "Operator: " : ""}${process.env.STRUCTURE_REPLY}`
  }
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
  spindle = child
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
      const answers = []
      for (const { id, prompt } of questions) {
        answers.push({ id, answer: process.env.STRUCTURE_BRIEF ? await authored(id, prompt) : answer(id, prompt) })
      }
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
    arm: structureArm ?? (calibrated ? "calibrated" : "control"),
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
      if (structural) {
        const recorded = data.messages
          .flatMap((m) => m.tool_calls ?? [])
          .find((c) => c.function?.name === "record_assessment")
        if (recorded) {
          step.assessment = JSON.parse(recorded.function.arguments)
        }
        step.hasReply = data.messages.some((m) => m.role === "user" && m.content?.includes('"answers"'))
        step.hasConstraint =
          Boolean(process.env.STRUCTURE_REPLY) &&
          data.messages.some((m) => m.role === "user" && m.content?.includes(process.env.STRUCTURE_REPLY))
      }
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
    return { ...meta, requests: steps.length, seconds: (Date.now() - start) / 1000, steps, result, error, exchanges }
  } finally {
    server.close()
  }
}

try {
  process.stdout.write(`${JSON.stringify(await run())}\n`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
