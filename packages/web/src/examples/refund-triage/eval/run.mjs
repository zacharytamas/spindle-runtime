import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

const MODELS_DEV_URL = "https://models.dev/api.json"
const PREFERRED_PROVIDERS = ["openai", "anthropic", "google", "openrouter"]

const projectDir = path.resolve(process.argv[2] ?? ".")
const spindleBin = process.env.SPINDLE_BIN ?? "spindle"
const scriptPath = process.env.EVAL_SCRIPT ? path.resolve(process.env.EVAL_SCRIPT) : undefined
const cases = JSON.parse(readFileSync(path.join(projectDir, "eval/cases.json"), "utf8"))
const rawModels = scriptPath
  ? [{ model: "scripted-dry-run" }]
  : JSON.parse(readFileSync(path.join(projectDir, "eval/models.json"), "utf8"))

const lookupPricing = (catalog, candidate) => {
  const tryEntry = (providerId, modelId) => {
    const cost = catalog?.[providerId]?.models?.[modelId]?.cost
    if (typeof cost?.input === "number" && typeof cost?.output === "number") {
      return {
        inputPrice: cost.input,
        outputPrice: cost.output,
        cachedPrice: typeof cost.cache_read === "number" ? cost.cache_read : undefined,
      }
    }
    return null
  }

  if (candidate.provider) {
    const direct = tryEntry(candidate.provider, candidate.model)
    if (direct) {
      return direct
    }
  }

  const slash = candidate.model.indexOf("/")
  if (slash !== -1) {
    const prefix = candidate.model.slice(0, slash)
    const suffix = candidate.model.slice(slash + 1)
    return tryEntry("openrouter", candidate.model) ?? tryEntry(prefix, suffix) ?? tryEntry(prefix, candidate.model)
  }

  for (const providerId of PREFERRED_PROVIDERS) {
    const hit = tryEntry(providerId, candidate.model)
    if (hit) {
      return hit
    }
  }

  for (const providerId of Object.keys(catalog ?? {})) {
    const hit = tryEntry(providerId, candidate.model)
    if (hit) {
      return hit
    }
  }
  return null
}

const enrichPricing = async (candidates) => {
  const needsLookup = !scriptPath && candidates.some((c) => c.inputPrice === undefined || c.outputPrice === undefined)
  if (!needsLookup) {
    return candidates
  }
  try {
    const response = await fetch(MODELS_DEV_URL)
    if (!response.ok) {
      console.error(`Warning: ${MODELS_DEV_URL} returned HTTP ${response.status}; using configured prices only.`)
      return candidates
    }
    const catalog = await response.json()
    return candidates.map((candidate) => {
      const found = lookupPricing(catalog, candidate)
      return {
        ...candidate,
        inputPrice: candidate.inputPrice ?? found?.inputPrice,
        outputPrice: candidate.outputPrice ?? found?.outputPrice,
        cachedPrice: candidate.cachedPrice ?? found?.cachedPrice,
      }
    })
  } catch (error) {
    console.error(`Warning: failed to fetch ${MODELS_DEV_URL} (${error.message}); using configured prices only.`)
    return candidates
  }
}

const models = await enrichPricing(rawModels)

const workDir = mkdtempSync(path.join(tmpdir(), "spindle-eval-"))
const keyFile = path.join(workDir, "key")
const dbPath = path.join(workDir, "eval.sqlite")
writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 })

const runCase = (candidate, testCase) => {
  const args = ["run", "refund_triage", "--dir", projectDir, "--db", dbPath, "-m", testCase.message]
  if (scriptPath) {
    args.push("--script", scriptPath)
  }
  const env = {
    ...process.env,
    SPINDLE_ENCRYPTION_KEY_FILE: keyFile,
    MODEL_ID: candidate.model,
    MODEL_INPUT_PRICE: candidate.inputPrice === undefined ? "" : String(candidate.inputPrice),
    MODEL_OUTPUT_PRICE: candidate.outputPrice === undefined ? "" : String(candidate.outputPrice),
    MODEL_CACHED_PRICE: candidate.cachedPrice === undefined ? "" : String(candidate.cachedPrice),
  }
  delete env.SPINDLE_ENCRYPTION_KEY

  const startedAt = performance.now()
  const proc = spawnSync(spindleBin, args, { env, encoding: "utf8" })
  const elapsedMs = Math.round(performance.now() - startedAt)
  const stderr = proc.stderr ?? ""
  const threadMatch = /^spindle: thread (?<threadId>\S+)/mu.exec(stderr)
  return {
    ok: proc.status === 0,
    threadId: threadMatch?.groups?.threadId ?? null,
    elapsedMs,
    stderr,
  }
}

const gradeThread = (db, threadId, expected) => {
  const kvRow = db.prepare("SELECT value FROM kv WHERE thread_id = ? AND key = 'decision'").get(threadId)
  const decision = kvRow ? JSON.parse(kvRow.value) : null
  const lookups = db
    .prepare(
      `SELECT json_extract(call.value, '$.function.arguments') AS args
      FROM messages AS result
      JOIN messages AS request ON request.seq = result.caller_seq AND request.thread_id = result.thread_id
      JOIN json_each(request.tool_calls) AS call ON json_extract(call.value, '$.id') = result.tool_call_id
      WHERE result.thread_id = ? AND result.role = 'tool' AND result.name = 'lookup_order'
        AND request.role = 'assistant' AND json_extract(call.value, '$.function.name') = 'lookup_order'
        AND result.seq < (
          SELECT MIN(caller_seq) FROM messages
          WHERE thread_id = ? AND role = 'tool' AND name = 'record_decision'
        )`,
    )
    .all(threadId, threadId)
  const lookedUpOrder = lookups.some(({ args }) => {
    try {
      const orderId = JSON.parse(args)?.orderId
      return typeof orderId === "string" && orderId.trim().toUpperCase() === expected.orderId
    } catch {
      return false
    }
  })
  const reasons = []

  if (!lookedUpOrder) {
    reasons.push(`expected a lookup_order result for ${expected.orderId} before the model requested record_decision`)
  }
  if (decision === null) {
    reasons.push("missing decision value")
  } else {
    if (decision.action !== expected.action) {
      reasons.push(`action ${decision.action} !== ${expected.action}`)
    }
    if (decision.orderId !== expected.orderId) {
      reasons.push(`orderId ${decision.orderId} !== ${expected.orderId}`)
    }
    if (decision.amountCents !== expected.amountCents) {
      reasons.push(`amountCents ${decision.amountCents} !== ${expected.amountCents}`)
    }
  }

  const stats = db
    .prepare(
      `SELECT
        COUNT(*) AS calls,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        CASE WHEN COUNT(cost_usd) = COUNT(*) THEN SUM(cost_usd) END AS cost_usd
      FROM model_calls
      WHERE thread_id = ?`,
    )
    .get(threadId)

  return {
    passed: reasons.length === 0,
    reasons,
    calls: Number(stats.calls ?? 0),
    tokens: Number(stats.prompt_tokens ?? 0) + Number(stats.completion_tokens ?? 0),
    costUsd: stats.cost_usd === null ? null : Number(stats.cost_usd),
  }
}

try {
  const activeCases = scriptPath ? [cases[0]] : cases
  const summary = []

  for (const candidate of models) {
    let passed = 0
    let totalCalls = 0
    let totalTokens = 0
    let totalCostUsd = 0
    let hasUnknownCost = false
    const latencies = []

    for (const testCase of activeCases) {
      const run = runCase(candidate, testCase)
      latencies.push(run.elapsedMs)

      if (!run.threadId) {
        console.error(`FAIL [${candidate.model}] ${testCase.id}: no thread created\n${run.stderr.trim()}`)
        continue
      }

      const db = new DatabaseSync(dbPath, { readOnly: true })
      const result = gradeThread(db, run.threadId, testCase.expected)
      db.close()

      if (run.ok && result.passed) {
        passed += 1
      } else {
        const detail =
          result.reasons.length > 0 ? result.reasons.join("; ") : `process exited non-zero: ${run.stderr.trim()}`
        console.error(`FAIL [${candidate.model}] ${testCase.id}: ${detail}`)
      }

      totalCalls += result.calls
      totalTokens += result.tokens
      if (result.costUsd === null) {
        hasUnknownCost = true
      } else {
        totalCostUsd += result.costUsd
      }
    }

    const sortedLatencies = latencies.toSorted((a, b) => a - b)
    const p50Ms = sortedLatencies[Math.floor(sortedLatencies.length / 2)] ?? 0
    summary.push({
      model: candidate.model,
      passed: `${passed}/${activeCases.length}`,
      passRate: passed / activeCases.length,
      calls: totalCalls,
      tokens: totalTokens,
      costUsd: hasUnknownCost ? null : totalCostUsd,
      p50Ms,
    })
  }

  const ranked = summary.toSorted((a, b) => b.passRate - a.passRate)

  console.table(
    ranked.map((row) => ({
      model: row.model,
      passed: row.passed,
      calls: row.calls,
      tokens: row.tokens,
      cost_usd: row.costUsd === null ? "n/a" : `$${row.costUsd.toFixed(6)}`,
      p50_ms: row.p50Ms,
    })),
  )

  const passing = ranked.filter((row) => row.passRate === 1)
  if (passing.length === 0) {
    console.log("No candidate reached 100% pass rate.")
    process.exitCode = 1
  } else if (passing.some((row) => row.costUsd === null)) {
    console.log("Cannot compare costs. At least one passing model has an unknown total.")
  } else {
    const [winner] = passing.toSorted((a, b) => a.costUsd - b.costUsd)
    console.log(`Cheapest passing model: ${winner.model} (${winner.passed})`)
  }
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
