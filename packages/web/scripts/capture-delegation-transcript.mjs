import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"

const WEB_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const REPO_ROOT = path.resolve(WEB_ROOT, "../..")
const CLI_MAIN = path.join(REPO_ROOT, "packages", "runtime", "dist", "cli", "main.js")
const EXPERT_DIR = path.join(WEB_ROOT, "src", "examples", "package-api-expert")
const DEFAULT_OUT = path.join(WEB_ROOT, "src", "examples", "delegation-transcript", "evidence.json")
const DEFAULT_MODEL = "inkling-2-mini:latest"
const DEFAULT_SPECIALIST_AGENT = "effect_v4_expert"
const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
const DUMMY_LOCAL_KEY = "ollama-local-unused"

const LEAK_PATTERNS = [
  /\/Users\/[^\s"'`<>]+/u,
  /\/var\/folders\/[^\s"'`<>]+/u,
  /\/private\/var\/[^\s"'`<>]+/u,
  /\bBearer\s+(?!<REDACTED_TOKEN>)[A-Za-z0-9._-]{6,}/u,
  /\bsk-[A-Za-z0-9_-]{8,}/u,
  /(?:OPENROUTER|ANTHROPIC|OPENAI)_API_KEY\s*=\s*(?!<)[^\s"']+/u,
]

const printHelp = () => {
  console.log(`Usage: node ./scripts/capture-delegation-transcript.mjs [options]

Options:
  --self-test              Run offline redaction, schema, leak, and solution checks
  --out <path>             Output JSON path (default: packages/web/src/examples/delegation-transcript/evidence.json)
  --keep-raw <dir>         Optional external directory to save unredacted capture files
  --codex-model <id>       Ollama model for codex exec (default: ${DEFAULT_MODEL})
  --spindle-model <id>     Ollama model for specialist agent (default: ${DEFAULT_MODEL})
  --specialist-agent <id>  Spindle agent name (default: ${DEFAULT_SPECIALIST_AGENT})
  --ollama-url <url>       Local Ollama base URL (default: ${DEFAULT_OLLAMA_URL})
  --help                   Show this help message`)
}

const parseCliArgs = (argv) => {
  const options = {
    help: false,
    selfTest: false,
    outPath: DEFAULT_OUT,
    keepRawDir: null,
    codexModel: DEFAULT_MODEL,
    spindleModel: DEFAULT_MODEL,
    specialistAgent: DEFAULT_SPECIALIST_AGENT,
    ollamaUrl: DEFAULT_OLLAMA_URL,
  }
  const valueFlags = new Map([
    ["--out", "outPath"],
    ["--keep-raw", "keepRawDir"],
    ["--codex-model", "codexModel"],
    ["--spindle-model", "spindleModel"],
    ["--specialist-agent", "specialistAgent"],
    ["--ollama-url", "ollamaUrl"],
  ])
  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx]
    if (arg === "--help" || arg === "-h") {
      options.help = true
    } else if (arg === "--self-test") {
      options.selfTest = true
    } else if (valueFlags.has(arg) && argv[idx + 1]) {
      const key = valueFlags.get(arg)
      options[key] = key === "outPath" || key === "keepRawDir" ? path.resolve(argv[idx + 1]) : argv[idx + 1]
      idx += 1
    } else {
      throw new Error(`Unknown or incomplete flag: ${arg}`)
    }
  }
  return options
}

const tailLines = (text, count = 40) => {
  if (!text) {
    return ""
  }
  return text.trim().split(/\r?\n/u).slice(-count).join("\n")
}

const runCmd = (bin, args, options = {}) => {
  const startedAt = performance.now()
  const res = spawnSync(bin, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: options.timeoutMs ?? 240_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  const elapsedMs = Math.round(performance.now() - startedAt)
  if (res.error) {
    const outTail = tailLines(res.stdout)
    const errTail = tailLines(res.stderr)
    const details = [res.error.message, outTail && `STDOUT:\n${outTail}`, errTail && `STDERR:\n${errTail}`]
      .filter(Boolean)
      .join("\n")
    throw new Error(details, { cause: res.error })
  }
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    combined: `${res.stdout ?? ""}${res.stderr ? `\n${res.stderr}` : ""}`.trim(),
    elapsedMs,
  }
}

const localBlockedEnv = (extra = {}) => ({
  ...process.env,
  HTTP_PROXY: "http://127.0.0.1:1",
  HTTPS_PROXY: "http://127.0.0.1:1",
  ALL_PROXY: "http://127.0.0.1:1",
  NO_PROXY: "127.0.0.1,localhost",
  NPM_CONFIG_USERCONFIG: "/dev/null",
  ...extra,
})

const buildFixtureFiles = () => {
  const packageJson = `${JSON.stringify(
    {
      name: "status-service-demo",
      private: true,
      type: "module",
      scripts: {
        typecheck: "tsc --noEmit",
        test: "node --test test/status-service.test.ts",
      },
    },
    null,
    2,
  )}\n`

  const tsconfigJson = `${JSON.stringify(
    {
      compilerOptions: {
        target: "ES2023",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        rewriteRelativeImportExtensions: true,
      },
      include: ["src/**/*.ts", "test/**/*.ts"],
    },
    null,
    2,
  )}\n`

  const agentsMd = [
    "# Workspace rules",
    "",
    "This repository pins `effect@4.2.1`, whose service APIs (`Context.Service`, `Context.make`, `Effect.provide`, `Effect.gen`) differ from Effect v3 (`Context.Tag`).",
    "Before writing `effect` code, delegate API questions to the local Spindle specialist instead of reading `node_modules/effect` directly:",
    "",
    "```sh",
    'node ./scripts/ask-specialist.mjs "<question naming the package>"',
    "```",
    "",
    "Do not inspect `node_modules/effect` directly. Use the compact verified brief returned by the specialist, then verify with `npm run typecheck` and `npm test`.",
    "",
  ].join("\n")

  const testFile = [
    'import assert from "node:assert/strict"',
    'import test from "node:test"',
    'import { Context, Effect } from "effect"',
    'import { StatusClock, buildStatusLine, provideStatusClock, runStatusLine } from "../src/status-service.ts"',
    "",
    'test("buildStatusLine yields StatusClock inside an Effect requiring that service", () => {',
    '  const effect: Effect.Effect<string, never, StatusClock> = buildStatusLine("api-edge")',
    "  assert.equal(Effect.isEffect(effect), true)",
    '  const ctx = Context.make(StatusClock, { nowIso: () => "2026-12-17T12:34:56Z" })',
    "  const line = Effect.runSync(Effect.provide(effect, ctx))",
    '  assert.equal(line, "[2026-12-17T12:34:56Z] api-edge")',
    "})",
    "",
    'test("provideStatusClock eliminates the StatusClock requirement cleanly", () => {',
    "  const bound: Effect.Effect<string, never, never> = provideStatusClock(",
    '    buildStatusLine("worker-1"),',
    '    () => "2026-12-17T00:00:00Z",',
    "  )",
    '  assert.equal(Effect.runSync(bound), "[2026-12-17T00:00:00Z] worker-1")',
    "})",
    "",
    'test("runStatusLine invokes nowIso once and formats the status line", () => {',
    "  let calls = 0",
    '  const line = runStatusLine("edge-2", () => {',
    "    calls += 1",
    '    return "2026-12-17T18:00:00Z"',
    "  })",
    "  assert.equal(calls, 1)",
    '  assert.equal(line, "[2026-12-17T18:00:00Z] edge-2")',
    "})",
    "",
  ].join("\n")

  const initialSource = [
    "// TODO: implement StatusClock, buildStatusLine, provideStatusClock, and runStatusLine using installed effect@4.2.1 APIs.",
    "export {}",
    "",
  ].join("\n")

  const prompt = [
    "Implement src/status-service.ts so npm run typecheck and npm test pass.",
    "Follow AGENTS.md: first delegate the installed effect@4.2.1 API question to ./scripts/ask-specialist.mjs instead of reading node_modules/effect,",
    "then implement src/status-service.ts using the returned brief and run npm run typecheck and npm test.",
  ].join(" ")

  return { packageJson, tsconfigJson, agentsMd, testFile, initialSource, prompt }
}

const askSpecialistWrapperSource = () =>
  [
    'import { spawnSync } from "node:child_process"',
    'import { appendFileSync } from "node:fs"',
    'import { DatabaseSync } from "node:sqlite"',
    "",
    'const question = process.argv.slice(2).join(" ").trim()',
    "if (!question) {",
    '  console.error("Usage: node ./scripts/ask-specialist.mjs <question>")',
    "  process.exit(1)",
    "}",
    "const dbPath = process.env.CAPTURE_SQLITE",
    "const startedAt = new Date().toISOString()",
    "const startedMs = performance.now()",
    "const proc = spawnSync(",
    "  process.execPath,",
    "  [",
    "    process.env.CAPTURE_SPINDLE_BIN,",
    '    "run",',
    '    process.env.CAPTURE_SPECIALIST_AGENT || "effect_v4_expert",',
    '    "--dir",',
    "    process.env.CAPTURE_SPECIALIST_DIR,",
    '    "--db",',
    "    dbPath,",
    '    "--trace",',
    '    "-m",',
    "    question,",
    "  ],",
    "  {",
    "    env: {",
    "      ...process.env,",
    "      TARGET_REPO: process.env.CAPTURE_WORK_DIR,",
    "      SPINDLE_CONFIG: process.env.CAPTURE_SPINDLE_CONFIG,",
    "      SPINDLE_ENCRYPTION_KEY_FILE: process.env.CAPTURE_SPINDLE_KEY,",
    '      LOCAL_OLLAMA_KEY: "ollama-local-unused",',
    "      MODEL_ID: process.env.CAPTURE_SPINDLE_MODEL,",
    "    },",
    '    encoding: "utf8",',
    "  },",
    ")",
    "const elapsedMs = Math.round(performance.now() - startedMs)",
    'const threadMatch = /^spindle: thread (?<threadId>\\S+)/mu.exec(proc.stderr ?? "")',
    "const threadId = threadMatch?.groups?.threadId ?? null",
    "appendFileSync(",
    "  process.env.CAPTURE_RUNS_LOG,",
    '  JSON.stringify({ question, startedAt, elapsedMs, status: proc.status, threadId, stdout: proc.stdout, stderr: proc.stderr }) + "\\n",',
    ")",
    "if (proc.status !== 0 || !threadId) {",
    '  console.error(proc.stderr?.trim() || "spindle run failed")',
    "  process.exit(proc.status || 1)",
    "}",
    "const db = new DatabaseSync(dbPath, { readOnly: true })",
    "const row = db.prepare(\"SELECT value FROM kv WHERE thread_id = ? AND key = 'answer'\").get(threadId)",
    "db.close()",
    "if (!row) {",
    '  console.error("Specialist finished without an answer")',
    "  process.exit(1)",
    "}",
    "const answer = JSON.parse(row.value)",
    'process.stdout.write(answer.brief + "\\n")',
    "",
  ].join("\n")

const linkWorkWorkspace = (workDir) => {
  const nm = path.join(workDir, "node_modules")
  const binDir = path.join(nm, ".bin")
  mkdirSync(binDir, { recursive: true })
  const links = [
    [path.join(REPO_ROOT, "node_modules", "effect"), path.join(nm, "effect")],
    [path.join(REPO_ROOT, "node_modules", "@types", "node"), path.join(nm, "@types_node")],
    [path.join(WEB_ROOT, "node_modules", "typescript"), path.join(nm, "typescript")],
    [path.join(WEB_ROOT, "node_modules", ".bin", "tsc"), path.join(binDir, "tsc")],
  ]
  for (const [sourcePath] of links) {
    if (!existsSync(sourcePath)) {
      throw new Error(`Missing required workspace dependency at ${sourcePath}`)
    }
  }
  mkdirSync(path.join(nm, "@types"), { recursive: true })
  symlinkSync(links[0][0], links[0][1], "dir")
  symlinkSync(links[1][0], path.join(nm, "@types", "node"), "dir")
  symlinkSync(links[2][0], links[2][1], "dir")
  symlinkSync(links[3][0], links[3][1], "file")
}

const stageCaptureEnvironment = (tempRoot, options) => {
  const specialistRoot = path.join(tempRoot, "specialist")
  const specialistProject = path.join(specialistRoot, "project")
  const specialistNm = path.join(specialistRoot, "node_modules")
  const captureDir = path.join(tempRoot, "capture")
  const workDir = path.join(tempRoot, "work")
  const codexHome = path.join(tempRoot, "codex_home")

  mkdirSync(specialistProject, { recursive: true })
  mkdirSync(specialistNm, { recursive: true })
  mkdirSync(captureDir, { recursive: true })
  mkdirSync(path.join(workDir, "src"), { recursive: true })
  mkdirSync(path.join(workDir, "test"), { recursive: true })
  mkdirSync(path.join(workDir, "scripts"), { recursive: true })
  mkdirSync(codexHome, { recursive: true })

  cpSync(EXPERT_DIR, specialistProject, { recursive: true })
  symlinkSync(
    path.join(REPO_ROOT, "packages", "runtime", "node_modules", "@standardagents"),
    path.join(specialistNm, "@standardagents"),
    "dir",
  )
  symlinkSync(path.join(REPO_ROOT, "packages", "runtime", "node_modules", "zod"), path.join(specialistNm, "zod"), "dir")
  symlinkSync(path.join(REPO_ROOT, "packages", "runtime"), path.join(specialistNm, "spindle-runtime"), "dir")
  symlinkSync(path.join(WEB_ROOT, "node_modules", "typescript"), path.join(specialistNm, "typescript"), "dir")

  const configPath = path.join(specialistRoot, "spindle-config.toml")
  const normalizedUrl = options.ollamaUrl.replace(/\/+$/u, "")
  writeFileSync(
    configPath,
    [
      "[providers.local_ollama]",
      'type = "openrouter"',
      `base_url = "${normalizedUrl}/v1"`,
      'api_key_env = "LOCAL_OLLAMA_KEY"',
      "",
      "[[routes]]",
      'provider = "openrouter"',
      `model = "${options.spindleModel}"`,
      'via = "local_ollama"',
      "",
    ].join("\n"),
  )

  const keyFile = path.join(specialistRoot, "key")
  writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 })

  const fixtures = buildFixtureFiles()
  linkWorkWorkspace(workDir)
  writeFileSync(path.join(workDir, "package.json"), fixtures.packageJson)
  writeFileSync(path.join(workDir, "tsconfig.json"), fixtures.tsconfigJson)
  writeFileSync(path.join(workDir, "AGENTS.md"), fixtures.agentsMd)
  writeFileSync(path.join(workDir, "test", "status-service.test.ts"), fixtures.testFile)
  writeFileSync(path.join(workDir, "src", "status-service.ts"), fixtures.initialSource)
  writeFileSync(path.join(workDir, "scripts", "ask-specialist.mjs"), askSpecialistWrapperSource())

  writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      "check_for_update_on_startup = false",
      'approval_policy = "never"',
      'sandbox_mode = "workspace-write"',
      "[sandbox_workspace_write]",
      "network_access = true",
      "[analytics]",
      "enabled = false",
      "",
    ].join("\n"),
  )

  return { specialistRoot, specialistProject, captureDir, workDir, codexHome, configPath, keyFile, fixtures }
}

const escapeRegExp = (value) => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")

const applyRuleToText = (text, rule) => {
  let updated = text
  for (const pattern of rule.patterns) {
    if (typeof pattern === "string") {
      if (pattern.length === 0) {
        continue
      }
      const parts = updated.split(pattern)
      if (parts.length > 1) {
        rule.occurrences += parts.length - 1
        updated = parts.join(rule.token)
      }
    } else {
      const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`
      const regex = new RegExp(pattern.source, flags)
      updated = updated.replace(regex, () => {
        rule.occurrences += 1
        return rule.token
      })
    }
  }
  return updated
}

const createRedactor = (ruleSpecs) => {
  const rules = ruleSpecs.map((spec) => ({ ...spec, occurrences: 0 }))

  const redactString = (value) => {
    let current = value
    for (const rule of rules) {
      current = applyRuleToText(current, rule)
    }
    return current
  }

  const redactValue = (value) => {
    if (typeof value === "string") {
      return redactString(value)
    }
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item))
    }
    if (value !== null && typeof value === "object") {
      const out = {}
      for (const [key, entry] of Object.entries(value)) {
        out[key] = redactValue(entry)
      }
      return out
    }
    return value
  }

  const report = () =>
    rules.map(({ token, category, reason, occurrences }) => ({
      token,
      category,
      reason,
      occurrences,
    }))

  return { redactString, redactValue, report }
}

const uniquePathVariants = (targetPath) => {
  const variants = [targetPath]
  if (existsSync(targetPath)) {
    variants.push(realpathSync(targetPath))
  }
  return [...new Set(variants)].toSorted((a, b) => b.length - a.length)
}

const buildCaptureRedactor = ({ workDir, specialistRoot, captureDir, repoRoot, homeDir, username }) => {
  const specs = [
    {
      token: "<WORK_DIR>",
      category: "filesystem_path",
      reason: "Temporary target workspace root replaced to avoid host user and tmp directory leakage.",
      patterns: uniquePathVariants(workDir),
    },
    {
      token: "<SPECIALIST_DIR>",
      category: "filesystem_path",
      reason: "Staged Spindle specialist directory replaced to remove temporary directory layout.",
      patterns: uniquePathVariants(specialistRoot),
    },
    {
      token: "<CAPTURE_DIR>",
      category: "filesystem_path",
      reason: "Temporary trace and SQLite capture directory replaced.",
      patterns: uniquePathVariants(captureDir),
    },
    {
      token: "<REPO_ROOT>",
      category: "filesystem_path",
      reason: "Local repository checkout path replaced with portable placeholder.",
      patterns: uniquePathVariants(repoRoot),
    },
    {
      token: "<HOME_DIR>",
      category: "filesystem_path",
      reason: "Host user home directory path replaced.",
      patterns: uniquePathVariants(homeDir),
    },
    {
      token: "<LOCAL_API_KEY>",
      category: "credential_placeholder",
      reason: "Synthetic local bearer token placeholder redacted.",
      patterns: [/\bBearer\s+[A-Za-z0-9._-]{6,}/u, /\bsk-[A-Za-z0-9_-]{8,}/u, DUMMY_LOCAL_KEY],
    },
  ]
  if (username.length >= 3) {
    specs.push({
      token: "<USER>",
      category: "os_username",
      reason: "Local OS account name in shell directory listings redacted.",
      patterns: [new RegExp(`\\b${escapeRegExp(username)}\\b`, "gu")],
    })
  }
  return createRedactor(specs)
}

const scanForLeaks = (serialized, extraPatterns = []) => {
  const findings = []
  for (const pattern of [...LEAK_PATTERNS, ...extraPatterns]) {
    const match = pattern.exec(serialized)
    if (match) {
      findings.push(`Matched forbidden leak pattern ${pattern}: ${match[0]}`)
    }
  }
  return findings
}

const hasRequiredEffectApis = (source) =>
  (/from\s+["']effect["']/u.test(source) || /from\s+["']effect\/[^"']+["']/u.test(source)) &&
  source.includes("Context.Service") &&
  source.includes("Effect.gen") &&
  ((source.includes("Context.make") && source.includes("Effect.provide")) || source.includes("Effect.provideService"))

const isDirectEffectRead = (command) => {
  if (!command || command.includes("ask-specialist.mjs")) {
    return false
  }
  return /node_modules\/effect/u.test(command) || /effect\/dist\/[^\s'"]*\.d\.ts/u.test(command)
}

const extractToolTrace = (db, threadId) => {
  const rows = db
    .prepare(
      `SELECT
        result.seq AS seq,
        result.name AS tool,
        result.tool_status AS status,
        result.content AS content,
        json_extract(call.value, '$.function.arguments') AS arguments
      FROM messages AS result
      JOIN messages AS request ON request.seq = result.caller_seq AND request.thread_id = result.thread_id
      JOIN json_each(request.tool_calls) AS call ON json_extract(call.value, '$.id') = result.tool_call_id
      WHERE result.thread_id = ? AND result.role = 'tool'
      ORDER BY result.seq ASC`,
    )
    .all(threadId)

  return rows.map((row) => {
    const text = row.content ?? ""
    return {
      seq: Number(row.seq),
      tool: row.tool,
      status: row.status,
      arguments: row.arguments ?? "{}",
      resultBytes: Buffer.byteLength(text, "utf8"),
      resultPreview: text.length > 280 ? `${text.slice(0, 280)}...` : text,
    }
  })
}

const readKvJson = (db, threadId, key, fallback) => {
  const row = db.prepare("SELECT value FROM kv WHERE thread_id = ? AND key = ?").get(threadId, key)
  return row ? JSON.parse(row.value) : fallback
}

const extractSpecialistRuns = (runsLogPath, dbPath) => {
  const rawLines = readFileSync(runsLogPath, "utf8").trim().split(/\r?\n/u).filter(Boolean)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return rawLines.map((line) => {
      const record = JSON.parse(line)
      const calls = db
        .prepare(
          `SELECT step, attempt, model_definition, provider_name, model_id, status, finish_reason,
                  prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, cached_tokens,
                  cost_usd, cost_source, created_at, updated_at
           FROM model_calls WHERE thread_id = ? ORDER BY step ASC, attempt ASC, created_at ASC`,
        )
        .all(record.threadId)

      const modelCalls = calls.map((call) => ({
        step: Number(call.step),
        attempt: Number(call.attempt),
        modelDefinition: call.model_definition,
        providerName: call.provider_name,
        modelId: call.model_id,
        status: call.status,
        finishReason: call.finish_reason,
        promptTokens: Number(call.prompt_tokens ?? 0),
        completionTokens: Number(call.completion_tokens ?? 0),
        totalTokens: Number(call.total_tokens ?? 0),
        reasoningTokens: call.reasoning_tokens === null ? null : Number(call.reasoning_tokens),
        cachedTokens: call.cached_tokens === null ? null : Number(call.cached_tokens),
        costUsd: call.cost_usd === null ? null : Number(call.cost_usd),
        costSource: call.cost_source,
        durationMs: Number(((Number(call.updated_at) - Number(call.created_at)) / 1000).toFixed(1)),
      }))

      const answer = readKvJson(db, record.threadId, "answer", null)
      const declarationBytesRead = Number(readKvJson(db, record.threadId, "declaration_bytes_read", 0))
      const verifiedHashes = readKvJson(db, record.threadId, "verified_hashes", [])
      const brief = answer?.brief ?? ""
      const traceLines = (record.stdout ?? "").split(/\r?\n/u).filter((entry) => entry.startsWith("step "))

      return {
        question: record.question,
        startedAt: record.startedAt,
        elapsedMs: Number(record.elapsedMs),
        exitCode: Number(record.status),
        threadId: record.threadId,
        traceLines,
        traceStdout: record.stdout ?? "",
        stderr: record.stderr ?? "",
        modelCalls,
        toolTrace: extractToolTrace(db, record.threadId),
        declarationBytesRead,
        briefBytes: Buffer.byteLength(brief, "utf8"),
        verifiedHashes,
        brief,
        answer,
      }
    })
  } finally {
    db.close()
  }
}

const buildCommandTimeline = (events) => {
  const commandTimeline = []
  for (const event of events) {
    if (event.type === "item.completed" && event.item?.type === "command_execution") {
      const { item } = event
      const output = item.aggregated_output ?? ""
      commandTimeline.push({
        id: item.id,
        command: item.command,
        exitCode: item.exit_code,
        status: item.status,
        outputBytes: Buffer.byteLength(output, "utf8"),
        outputPreview: output.length > 360 ? `${output.slice(0, 360)}...` : output,
      })
    }
  }
  return commandTimeline
}

const parseCodexJsonl = (jsonlText) => {
  const events = jsonlText
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line))

  let finalMessage = ""
  let usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }
  let directNodeModulesReads = 0

  for (const event of events) {
    if (event.type === "item.completed" && event.item?.type === "command_execution") {
      if (isDirectEffectRead(event.item.command)) {
        directNodeModulesReads += 1
      }
    } else if (event.type === "item.completed" && event.item?.type === "agent_message") {
      finalMessage = event.item.text ?? ""
    } else if (event.type === "turn.completed" && event.usage) {
      ;({ usage } = event)
    }
  }

  return { events, finalMessage, usage, directNodeModulesReads }
}

const buildEnvironmentMetadata = (options) => {
  const spindleVer = runCmd(process.execPath, [CLI_MAIN, "--version"]).stdout.trim()
  const codexVer = runCmd("codex", ["--version"]).stdout.trim()
  const effectPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "node_modules", "effect", "package.json"), "utf8"))
  const tsPkg = JSON.parse(readFileSync(path.join(WEB_ROOT, "node_modules", "typescript", "package.json"), "utf8"))
  return {
    platform: `${os.platform()} ${os.arch()} (${os.release()})`,
    nodeVersion: process.version,
    spindleVersion: spindleVer,
    codexCliVersion: codexVer,
    effectVersion: effectPkg.version,
    typescriptVersion: tsPkg.version,
    ollamaUrl: options.ollamaUrl,
    codexModel: options.codexModel,
    spindleModel: options.spindleModel,
    specialistAgent: options.specialistAgent,
    externalNetworkBlocked: true,
    billingMode: "local_ollama_zero_spend",
  }
}

const buildSummaryMetrics = ({ codexParsed, outerWallMs, outerExitCode, specialistRuns }) => {
  const allCalls = specialistRuns.flatMap((run) => run.modelCalls)
  const specialistWallMs = specialistRuns.reduce((sum, run) => sum + run.elapsedMs, 0)
  const specialistModelMs = Number(allCalls.reduce((sum, call) => sum + call.durationMs, 0).toFixed(1))
  const specialistPromptTokens = allCalls.reduce((sum, call) => sum + call.promptTokens, 0)
  const specialistCompletionTokens = allCalls.reduce((sum, call) => sum + call.completionTokens, 0)
  const specialistTotalTokens = allCalls.reduce((sum, call) => sum + call.totalTokens, 0)
  const declarationBytesRead = specialistRuns.reduce((sum, run) => sum + run.declarationBytesRead, 0)
  const briefBytes = specialistRuns.at(-1)?.briefBytes ?? 0
  const hasAllCosts = allCalls.length > 0 && allCalls.every((call) => call.costUsd !== null)
  const costUsd = hasAllCosts ? allCalls.reduce((sum, call) => sum + call.costUsd, 0) : null

  return {
    outerWallMs,
    outerExitCode,
    outerInputTokens: Number(codexParsed.usage.input_tokens ?? 0),
    outerCachedInputTokens: Number(codexParsed.usage.cached_input_tokens ?? 0),
    outerOutputTokens: Number(codexParsed.usage.output_tokens ?? 0),
    outerReasoningOutputTokens: Number(codexParsed.usage.reasoning_output_tokens ?? 0),
    outerBilledCostUsd: 0,
    delegationCount: specialistRuns.length,
    directNodeModulesReadsByCodex: codexParsed.directNodeModulesReads,
    specialistWallMs,
    specialistModelMs,
    specialistStepCount: allCalls.length,
    specialistModelCalls: allCalls.length,
    specialistPromptTokens,
    specialistCompletionTokens,
    specialistTotalTokens,
    specialistCostUsd: costUsd,
    specialistCostSource: allCalls.find((call) => call.costSource)?.costSource ?? null,
    declarationBytesRead,
    briefBytes,
    contextReductionFactor: briefBytes > 0 ? Number((declarationBytesRead / briefBytes).toFixed(1)) : 0,
  }
}

const verifyWorkspaceSolution = (workDir) => {
  const typecheck = runCmd(path.join(workDir, "node_modules", ".bin", "tsc"), ["--noEmit"], {
    cwd: workDir,
    env: localBlockedEnv(),
  })
  const tests = runCmd(process.execPath, ["--test", "test/status-service.test.ts"], {
    cwd: workDir,
    env: localBlockedEnv(),
  })
  const finalSource = readFileSync(path.join(workDir, "src", "status-service.ts"), "utf8")
  return {
    finalSource,
    typecheck: {
      command: "./node_modules/.bin/tsc --noEmit",
      exitCode: typecheck.exitCode,
      output: typecheck.combined,
    },
    tests: { command: "node --test test/status-service.test.ts", exitCode: tests.exitCode, output: tests.combined },
  }
}

const verifyOllamaReachable = async (ollamaUrl) => {
  const url = `${ollamaUrl.replace(/\/+$/u, "")}/api/tags`
  let response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(3000) })
  } catch (error) {
    throw new Error(`Local Ollama unreachable at ${url}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    })
  }
  if (!response.ok) {
    throw new Error(`Local Ollama returned HTTP ${response.status} from ${url}`)
  }
}

const archiveRawFiles = (keepRawDir, { codexStdout, codexStderr, runsLogPath, dbPath, finalSource }) => {
  if (!keepRawDir) {
    return
  }
  mkdirSync(keepRawDir, { recursive: true })
  writeFileSync(path.join(keepRawDir, "codex.jsonl"), codexStdout)
  writeFileSync(path.join(keepRawDir, "codex.stderr"), codexStderr)
  cpSync(runsLogPath, path.join(keepRawDir, "specialist-runs.jsonl"))
  cpSync(dbPath, path.join(keepRawDir, "specialist.sqlite"))
  writeFileSync(path.join(keepRawDir, "status-service.ts"), finalSource)
}

const assertEvidenceSchema = (evidence) => {
  const required = ["environment", "summary", "workspace", "codex", "specialist", "verification", "redactions"]
  for (const key of required) {
    if (!evidence[key] || typeof evidence[key] !== "object") {
      throw new Error(`evidence.json missing required object field "${key}"`)
    }
  }
  if (evidence.schemaVersion !== 1) {
    throw new Error(`Expected schemaVersion 1, got ${evidence.schemaVersion}`)
  }
  const { summary, specialist, verification } = evidence
  if (summary.directNodeModulesReadsByCodex !== 0) {
    throw new Error(`Expected 0 direct node_modules reads, got ${summary.directNodeModulesReadsByCodex}`)
  }
  if (!(summary.declarationBytesRead > summary.briefBytes && summary.briefBytes > 0)) {
    throw new Error(
      `Invalid context reduction counts: read=${summary.declarationBytesRead}, brief=${summary.briefBytes}`,
    )
  }
  if (!(summary.specialistModelCalls > 0 && specialist.runs?.length > 0)) {
    throw new Error("Expected at least one specialist run and model call")
  }
  if (verification.typecheck?.exitCode !== 0 || verification.tests?.exitCode !== 0) {
    throw new Error("Captured solution failed verification checks")
  }
  if (!hasRequiredEffectApis(verification.finalSource ?? "")) {
    throw new Error("Captured finalSource does not use Context.Service, Effect.gen, Context.make, and Effect.provide")
  }
  const leaks = scanForLeaks(JSON.stringify(evidence))
  if (leaks.length > 0) {
    throw new Error(`Redaction leak check failed: ${leaks.join("; ")}`)
  }
}

const runRedactionSelfTest = () => {
  const redactor = createRedactor([
    {
      token: "<WORK_DIR>",
      category: "filesystem_path",
      reason: "test",
      patterns: ["/private/var/folders/xx/yy/T/tmp.123/work", "/Users/alice/work"],
    },
    {
      token: "<LOCAL_API_KEY>",
      category: "credential_placeholder",
      reason: "test",
      patterns: [/\bBearer\s+[A-Za-z0-9._-]{6,}/u, /\bsk-[A-Za-z0-9_-]{8,}/u],
    },
    {
      token: "<USER>",
      category: "os_username",
      reason: "test",
      patterns: [/\balice\b/gu],
    },
  ])
  const sample = {
    path: "/Users/alice/work/src/status-service.ts",
    macTmp: "/private/var/folders/xx/yy/T/tmp.123/work/AGENTS.md",
    auth: "Authorization: Bearer sk-test-1234",
    listing: "-rw-r--r-- 1 alice staff 481 Dec 17 15:31 AGENTS.md",
  }
  const redacted = redactor.redactValue(sample)
  const report = redactor.report()
  const serialized = JSON.stringify(redacted)
  if (redacted.path !== "<WORK_DIR>/src/status-service.ts" || redacted.macTmp !== "<WORK_DIR>/AGENTS.md") {
    throw new Error(`Redaction path test failed: ${serialized}`)
  }
  if (!redacted.auth.includes("<LOCAL_API_KEY>") || !redacted.listing.includes(" 1 <USER> staff ")) {
    throw new Error(`Redaction token test failed: ${serialized}`)
  }
  if (report[0].occurrences !== 2 || report[1].occurrences !== 1 || report[2].occurrences !== 1) {
    throw new Error(`Unexpected redaction counts: ${JSON.stringify(report)}`)
  }
  if (scanForLeaks(serialized).length > 0) {
    throw new Error(`Leak remained in self-test output: ${serialized}`)
  }
}

const runOfflineSelfTest = (evidencePath) => {
  runRedactionSelfTest()
  if (!existsSync(evidencePath)) {
    throw new Error(`Missing evidence file at ${evidencePath}`)
  }
  const evidence = JSON.parse(readFileSync(evidencePath, "utf8"))
  assertEvidenceSchema(evidence)

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "spindle-transcript-selftest-"))
  try {
    mkdirSync(path.join(tempDir, "src"), { recursive: true })
    mkdirSync(path.join(tempDir, "test"), { recursive: true })
    linkWorkWorkspace(tempDir)
    const fixtures = buildFixtureFiles()
    writeFileSync(path.join(tempDir, "package.json"), fixtures.packageJson)
    writeFileSync(path.join(tempDir, "tsconfig.json"), fixtures.tsconfigJson)
    writeFileSync(path.join(tempDir, "test", "status-service.test.ts"), evidence.workspace.testFile)
    writeFileSync(path.join(tempDir, "src", "status-service.ts"), evidence.verification.finalSource)

    const verified = verifyWorkspaceSolution(tempDir)
    if (verified.typecheck.exitCode !== 0 || verified.tests.exitCode !== 0) {
      throw new Error(
        `Offline solution verification failed:\nTYPECHECK:\n${verified.typecheck.output}\nTESTS:\n${verified.tests.output}`,
      )
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  console.log(`capture-delegation-transcript --self-test: OK (${evidencePath})`)
}

const runLiveCapture = async (options) => {
  if (!existsSync(CLI_MAIN)) {
    throw new Error(`Missing built CLI at ${CLI_MAIN}. Run pnpm build in the repository root first.`)
  }
  await verifyOllamaReachable(options.ollamaUrl)

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "spindle-delegation-capture-"))
  try {
    const staged = stageCaptureEnvironment(tempRoot, options)
    const dbPath = path.join(staged.captureDir, "specialist.sqlite")
    const runsLogPath = path.join(staged.captureDir, "specialist-runs.jsonl")
    const codexResult = runCmd(
      "codex",
      [
        "exec",
        "--oss",
        "--local-provider",
        "ollama",
        "-m",
        options.codexModel,
        "--disable",
        "unified_exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "--add-dir",
        staged.captureDir,
        "--add-dir",
        staged.specialistRoot,
        "--json",
        "-C",
        staged.workDir,
        staged.fixtures.prompt,
      ],
      {
        timeoutMs: 480_000,
        env: localBlockedEnv({
          CODEX_HOME: staged.codexHome,
          CAPTURE_SQLITE: dbPath,
          CAPTURE_RUNS_LOG: runsLogPath,
          CAPTURE_SPINDLE_BIN: CLI_MAIN,
          CAPTURE_SPECIALIST_DIR: staged.specialistProject,
          CAPTURE_SPECIALIST_AGENT: options.specialistAgent,
          CAPTURE_WORK_DIR: staged.workDir,
          CAPTURE_SPINDLE_CONFIG: staged.configPath,
          CAPTURE_SPINDLE_KEY: staged.keyFile,
          CAPTURE_SPINDLE_MODEL: options.spindleModel,
        }),
      },
    )

    if (!existsSync(runsLogPath) || !existsSync(dbPath)) {
      throw new Error(`Codex exited (${codexResult.exitCode}) without invoking ask-specialist.mjs`)
    }
    const codexParsed = parseCodexJsonl(codexResult.stdout)
    const specialistRuns = extractSpecialistRuns(runsLogPath, dbPath)
    const verification = verifyWorkspaceSolution(staged.workDir)

    archiveRawFiles(options.keepRawDir, {
      codexStdout: codexResult.stdout,
      codexStderr: codexResult.stderr,
      runsLogPath,
      dbPath,
      finalSource: verification.finalSource,
    })

    const { username } = os.userInfo()
    const redactor = buildCaptureRedactor({
      workDir: staged.workDir,
      specialistRoot: staged.specialistRoot,
      captureDir: staged.captureDir,
      repoRoot: REPO_ROOT,
      homeDir: os.homedir(),
      username,
    })

    const rawEvidence = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      environment: buildEnvironmentMetadata(options),
      summary: buildSummaryMetrics({
        codexParsed,
        outerWallMs: codexResult.elapsedMs,
        outerExitCode: codexResult.exitCode,
        specialistRuns,
      }),
      workspace: {
        name: "status-service-demo",
        prompt: staged.fixtures.prompt,
        agentsMd: staged.fixtures.agentsMd,
        testFile: staged.fixtures.testFile,
        initialSource: staged.fixtures.initialSource,
      },
      codex: {
        events: codexParsed.events,
        finalMessage: codexParsed.finalMessage,
      },
      specialist: { runs: specialistRuns },
      verification,
    }

    const redactedEvidence = redactor.redactValue(rawEvidence)
    const evidence = {
      ...redactedEvidence,
      codex: {
        ...redactedEvidence.codex,
        commandTimeline: buildCommandTimeline(redactedEvidence.codex.events),
      },
      redactions: redactor.report(),
    }
    const userLeak =
      username.length >= 3
        ? [
            new RegExp(`\\b${escapeRegExp(username)}\\b`, "u"),
            ...(username.length >= 5 ? [new RegExp(`${escapeRegExp(username.slice(0, 5))}[a-z]*\\.\\.\\.`, "iu")] : []),
          ]
        : []
    const extraLeaks = scanForLeaks(JSON.stringify(evidence), userLeak)
    if (extraLeaks.length > 0) {
      throw new Error(`Post-redaction leak detected: ${extraLeaks.join("; ")}`)
    }
    assertEvidenceSchema(evidence)
    mkdirSync(path.dirname(options.outPath), { recursive: true })
    writeFileSync(options.outPath, `${JSON.stringify(evidence, null, 2)}\n`)
    console.log(
      `Captured genuine delegation transcript to ${options.outPath} (${evidence.summary.specialistModelCalls} specialist calls, ${evidence.summary.declarationBytesRead} -> ${evidence.summary.briefBytes} bytes)`,
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

const main = async () => {
  const options = parseCliArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }
  if (options.selfTest) {
    runOfflineSelfTest(options.outPath)
    return
  }
  await runLiveCapture(options)
}

await main()
