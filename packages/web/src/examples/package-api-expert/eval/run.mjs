import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { resolveDeclarationPath, resolveInstalledPackage } from "../lib/package-fs.ts"
import { typecheckSnippet } from "../lib/typecheck.ts"

const MODELS_DEV_URL = "https://models.dev/api.json"
const PREFERRED_PROVIDERS = ["openai", "anthropic", "google", "openrouter"]

const projectDir = path.resolve(process.argv[2] ?? ".")
const envTarget = process.env.TARGET_REPO?.trim()
const targetRepo = path.resolve(envTarget && envTarget.length > 0 ? envTarget : projectDir)
process.env.TARGET_REPO = targetRepo

const spindleBin = process.env.SPINDLE_BIN ?? "spindle"
const agentName = process.env.EVAL_AGENT ?? "package_api_expert"
const packageFilter = process.env.EVAL_PACKAGE
const scriptPath = process.env.EVAL_SCRIPT ? path.resolve(process.env.EVAL_SCRIPT) : undefined

const allCases = JSON.parse(readFileSync(path.join(projectDir, "eval/cases.json"), "utf8"))
const filteredCases = packageFilter ? allCases.filter((item) => item.packageName === packageFilter) : allCases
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

const workDir = mkdtempSync(path.join(tmpdir(), "spindle-api-eval-"))
const keyFile = path.join(workDir, "key")
const dbPath = path.join(workDir, "eval.sqlite")
writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 })

const runCase = (candidate, testCase) => {
  const args = ["run", agentName, "--dir", projectDir, "--db", dbPath, "-m", testCase.message]
  if (scriptPath) {
    args.push("--script", scriptPath)
  }
  const env = {
    ...process.env,
    TARGET_REPO: targetRepo,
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

const gradeAnswer = (answer, expected, reasons) => {
  if (answer === null) {
    reasons.push("missing answer value in kv")
    return
  }
  const pkg = resolveInstalledPackage(expected.packageName, targetRepo)
  if (answer.packageName !== expected.packageName) {
    reasons.push(`packageName ${answer.packageName} !== ${expected.packageName}`)
  }
  if (pkg && answer.packageVersion !== pkg.version) {
    reasons.push(`packageVersion ${answer.packageVersion} !== ${pkg.version}`)
  }
  if (
    !answer.imports?.some(
      (specifier) =>
        specifier === expected.requiredImportPrefix || specifier.startsWith(`${expected.requiredImportPrefix}/`),
    )
  ) {
    reasons.push(`imports missing ${expected.requiredImportPrefix}`)
  }
  for (const token of expected.requiredSnippetTokens) {
    if (!answer.snippet?.includes(token)) {
      reasons.push(`snippet missing ${token}`)
    }
  }
  for (const forbidden of expected.forbiddenSnippetTokens) {
    if (answer.snippet?.includes(forbidden)) {
      reasons.push(`snippet contains forbidden token ${forbidden}`)
    }
  }
  const check = typecheckSnippet(answer.snippet ?? "", targetRepo)
  if (!check.ok) {
    reasons.push(`snippet failed independent typecheck: ${check.diagnostics.map((d) => d.message).join(" | ")}`)
  }
  if (pkg) {
    for (const citation of answer.citations ?? []) {
      if (resolveDeclarationPath(pkg.rootDir, citation.file) === null) {
        reasons.push(`invalid citation file ${citation.file}`)
      }
    }
  }
}

const gradeThread = (db, threadId, expected) => {
  const answerRow = db.prepare("SELECT value FROM kv WHERE thread_id = ? AND key = 'answer'").get(threadId)
  const readBytesRow = db
    .prepare("SELECT value FROM kv WHERE thread_id = ? AND key = 'declaration_bytes_read'")
    .get(threadId)
  const answer = answerRow ? JSON.parse(answerRow.value) : null
  const declarationBytes = readBytesRow ? Number(JSON.parse(readBytesRow.value)) : 0
  const briefBytes = answer?.brief ? Buffer.byteLength(answer.brief, "utf8") : 0

  // Calls in one step share caller_seq. Their result rows preserve execution order.
  const finalAnswerSeqRow = db
    .prepare(
      `SELECT MAX(seq) AS seq FROM messages
      WHERE thread_id = ? AND role = 'tool' AND name = 'answer_api_question' AND tool_status = 'success'`,
    )
    .get(threadId)
  const finalAnswerSeq = finalAnswerSeqRow?.seq ?? null

  const reads =
    finalAnswerSeq === null
      ? []
      : db
          .prepare(
            `SELECT json_extract(call.value, '$.function.arguments') AS args
            FROM messages AS result
            JOIN messages AS request ON request.seq = result.caller_seq AND request.thread_id = result.thread_id
            JOIN json_each(request.tool_calls) AS call ON json_extract(call.value, '$.id') = result.tool_call_id
            WHERE result.thread_id = ? AND result.role = 'tool'
              AND result.name IN ('read_declaration', 'search_declarations')
              AND result.tool_status = 'success'
              AND request.role = 'assistant'
              AND json_extract(call.value, '$.function.name') IN ('read_declaration', 'search_declarations')
              AND result.seq < ?`,
          )
          .all(threadId, finalAnswerSeq)

  const readExpectedPackage = reads.some(({ args }) => {
    try {
      return JSON.parse(args)?.packageName?.trim() === expected.packageName
    } catch {
      return false
    }
  })

  const verifiedBeforeAnswer =
    finalAnswerSeq !== null &&
    Boolean(
      db
        .prepare(
          `SELECT 1 FROM messages
          WHERE thread_id = ? AND role = 'tool' AND name = 'verify_snippet'
            AND tool_status = 'success' AND seq < ?
          LIMIT 1`,
        )
        .get(threadId, finalAnswerSeq),
    )

  const reasons = []
  if (!readExpectedPackage) {
    reasons.push(`expected a declaration lookup for ${expected.packageName} before answer_api_question`)
  }
  if (!verifiedBeforeAnswer) {
    reasons.push("expected a successful verify_snippet result before answer_api_question")
  }
  gradeAnswer(answer, expected, reasons)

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
    declarationBytes,
    briefBytes,
  }
}

try {
  const activeCases = scriptPath ? [filteredCases[0]] : filteredCases
  const summary = []

  for (const candidate of models) {
    let passed = 0
    let totalCalls = 0
    let totalTokens = 0
    let totalCostUsd = 0
    let hasUnknownCost = false
    let totalReadBytes = 0
    let totalBriefBytes = 0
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
      totalReadBytes += result.declarationBytes
      totalBriefBytes += result.briefBytes
      if (result.costUsd === null) {
        hasUnknownCost = true
      } else {
        totalCostUsd += result.costUsd
      }
    }

    const sortedLatencies = latencies.toSorted((a, b) => a - b)
    const p50Ms = sortedLatencies[Math.floor(sortedLatencies.length / 2)] ?? 0
    summary.push({
      agent: agentName,
      model: candidate.model,
      passed: `${passed}/${activeCases.length}`,
      passRate: passed / activeCases.length,
      calls: totalCalls,
      tokens: totalTokens,
      readBytes: totalReadBytes,
      briefBytes: totalBriefBytes,
      costUsd: hasUnknownCost ? null : totalCostUsd,
      p50Ms,
    })
  }

  const ranked = summary.toSorted((a, b) => b.passRate - a.passRate)

  console.table(
    ranked.map((row) => ({
      agent: row.agent,
      model: row.model,
      passed: row.passed,
      calls: row.calls,
      tokens: row.tokens,
      read_bytes: row.readBytes,
      brief_bytes: row.briefBytes,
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
