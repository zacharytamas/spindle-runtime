import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"

const WEB_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const REPO_ROOT = path.resolve(WEB_ROOT, "../..")
const CLI_MAIN = path.join(REPO_ROOT, "packages", "runtime", "dist", "cli", "main.js")
const EXAMPLES_DIR = path.join(WEB_ROOT, "src", "examples")

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const runSync = (bin, args, options = {}) => {
  const start = performance.now()
  const result = spawnSync(bin, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
  })
  const elapsedMs = performance.now() - start
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(
      `Command failed (exit ${result.status}): ${bin} ${args.join(" ")}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    )
  }
  return { elapsedMs, stdout: result.stdout, stderr: result.stderr }
}

const stats = (samples) => {
  const sorted = samples.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return {
    samples: sorted.length,
    minMs: Number(sorted[0].toFixed(1)),
    medianMs: Number(median.toFixed(1)),
    p95Ms: Number(sorted[p95Index].toFixed(1)),
    maxMs: Number(sorted.at(-1).toFixed(1)),
  }
}

const measureSync = (fn, { warmup = 1, iterations = 7 } = {}) => {
  for (let i = 0; i < warmup; i += 1) {
    fn()
  }
  const times = []
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now()
    fn()
    times.push(performance.now() - start)
  }
  return stats(times)
}

const linkRuntimeDeps = (dir) => {
  const nm = path.join(dir, "node_modules")
  mkdirSync(nm, { recursive: true })
  symlinkSync(
    path.join(REPO_ROOT, "packages", "runtime", "node_modules", "@standardagents"),
    path.join(nm, "@standardagents"),
    "dir",
  )
  symlinkSync(path.join(REPO_ROOT, "packages", "runtime", "node_modules", "zod"), path.join(nm, "zod"), "dir")
  symlinkSync(path.join(REPO_ROOT, "packages", "runtime"), path.join(nm, "spindle-runtime"), "dir")
}

const startStubProviderServer = () =>
  new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on("data", (chunk) => chunks.push(chunk))
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        const stream = body.stream !== false
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream" })
          const events = [
            { id: "bench-gen", choices: [{ delta: { content: "Acknowledged." } }] },
            { choices: [{ delta: {}, finish_reason: "stop" }] },
            { choices: [], usage: { prompt_tokens: 16, completion_tokens: 2, total_tokens: 18 } },
          ]
          for (const event of events) {
            res.write(`data: ${JSON.stringify(event)}\n\n`)
          }
          res.end("data: [DONE]\n\n")
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: "bench-gen",
            choices: [{ message: { role: "assistant", content: "Acknowledged." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 16, completion_tokens: 2, total_tokens: 18 },
          }),
        )
      })
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` })
    })
  })

const readRssMiB = (pid) => {
  const res = spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" })
  const kb = Math.trunc(Number(res.stdout.trim()))
  return Number.isFinite(kb) ? Number((kb / 1024).toFixed(1)) : null
}

const waitForThreadIdle = async (baseUrl, apiKey, threadId, expectedMessages) => {
  const deadline = performance.now() + 15_000
  while (performance.now() < deadline) {
    const res = await fetch(`${baseUrl}/threads/${threadId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    const data = await res.json()
    if (data.status?.state === "failed") {
      throw new Error(`Thread ${threadId} failed: ${data.status.reason ?? "unknown"}`)
    }
    if (data.status?.state === "idle") {
      const msgRes = await fetch(`${baseUrl}/threads/${threadId}/messages?limit=10`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      })
      const msgData = await msgRes.json()
      if (msgData.messages.length >= expectedMessages) {
        return
      }
    }
    await sleep(5)
  }
  throw new Error(`Timed out waiting for thread ${threadId} to reach idle`)
}

const startSpindleServer = (projectDir, dbPath, env) =>
  new Promise((resolve, reject) => {
    const start = performance.now()
    const child = spawn(
      process.execPath,
      [CLI_MAIN, "serve", projectDir, "--db", dbPath, "--host", "127.0.0.1", "--port", "0"],
      { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
    )
    let stderr = ""
    let settled = false
    const onErr = (chunk) => {
      stderr += chunk.toString("utf8")
      const match = /spindle: listening (?<url>http:\/\/127\.0\.0\.1:\d+)/u.exec(stderr)
      if (match?.groups?.url && !settled) {
        settled = true
        resolve({ child, url: match.groups.url, startupMs: Number((performance.now() - start).toFixed(1)) })
      }
    }
    child.stderr.on("data", onErr)
    child.on("exit", (code) => {
      if (!settled) {
        settled = true
        reject(new Error(`spindle serve exited early (${code}): ${stderr}`))
      }
    })
  })

const stopChild = (child) =>
  new Promise((resolve) => {
    child.once("exit", () => resolve())
    child.kill("SIGTERM")
  })

const measureLongHistories = async (demoDir, tmp, keyFile, bin) => {
  const oneTurnScript = path.join(tmp, "one-turn.json")
  writeFileSync(oneTurnScript, JSON.stringify({ responses: [{ text: "Recorded." }], repeat: true }))
  const batchScript = path.join(tmp, "batch.json")
  const batchResponses = []
  for (let i = 0; i < 40; i += 1) {
    batchResponses.push({
      toolCalls: [{ id: `c_${i}`, name: "save_note", arguments: { key: `k${i}`, value: `v${i}` } }],
    })
  }
  batchResponses.push({ text: "Batch complete." })
  writeFileSync(batchScript, JSON.stringify({ responses: batchResponses }))

  const dbPath = path.join(tmp, "history.sqlite")
  const env = { SPINDLE_ENCRYPTION_KEY_FILE: keyFile }
  const firstRun = runSync(bin, [CLI_MAIN, "run", "demo", "--db", dbPath, "--script", oneTurnScript, "-m", "start"], {
    cwd: demoDir,
    env,
  })
  const threadMatch = /thread (?<id>[0-9a-f-]+)/u.exec(firstRun.stderr)
  if (!threadMatch?.groups?.id) {
    throw new Error(`Could not extract thread ID from stderr:\n${firstRun.stderr}`)
  }
  const threadId = threadMatch.groups.id

  const countMessages = () => {
    const out = runSync("sqlite3", [dbPath, "SELECT COUNT(*) FROM messages;"]).stdout.trim()
    return Math.trunc(Number(out))
  }

  const measureSend = () =>
    measureSync(
      () => {
        runSync(
          bin,
          [CLI_MAIN, "send", threadId, "--dir", demoDir, "--db", dbPath, "--script", oneTurnScript, "-m", "ping"],
          {
            cwd: demoDir,
            env,
          },
        )
      },
      { warmup: 1, iterations: 5 },
    )

  const checkpoints = [{ storedMessages: countMessages(), sendOneStep: measureSend() }]

  const growHistory = (targetMessages) => {
    while (countMessages() < targetMessages) {
      runSync(
        bin,
        [CLI_MAIN, "send", threadId, "--dir", demoDir, "--db", dbPath, "--script", batchScript, "-m", "grow"],
        { cwd: demoDir, env },
      )
    }
  }

  growHistory(100)
  checkpoints.push({ storedMessages: countMessages(), sendOneStep: measureSend() })

  growHistory(400)
  checkpoints.push({ storedMessages: countMessages(), sendOneStep: measureSend() })

  return checkpoints
}

const measureServerAndConcurrency = async (tmp, keyFile) => {
  const srvProj = path.join(tmp, "srv-proj")
  runSync(process.execPath, [CLI_MAIN, "init", "srv-proj", "--provider", "openai-compatible", "--name", "echo_agent"], {
    cwd: tmp,
  })
  linkRuntimeDeps(srvProj)

  const dbPath = path.join(tmp, "server.sqlite")
  const keyEnv = { SPINDLE_ENCRYPTION_KEY_FILE: keyFile }
  const apiKey = runSync(process.execPath, [CLI_MAIN, "key", "add", "bench", "--db", dbPath], {
    env: keyEnv,
  }).stdout.trim()

  const stub = await startStubProviderServer()
  const serverEnv = {
    ...keyEnv,
    OPENAI_BASE_URL: stub.baseUrl,
    OPENAI_API_KEY: "bench-local-key",
  }

  let srv
  try {
    srv = await startSpindleServer(srvProj, dbPath, serverEnv)
    // Warm up one agents list request then sample idle RSS
    const agentsRes = await fetch(`${srv.url}/agents`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    if (!agentsRes.ok) {
      throw new Error(`GET /agents failed: ${agentsRes.status}`)
    }
    await sleep(100)
    const idleRssMiB = readRssMiB(srv.child.pid)

    const runBatch = async (concurrency) => {
      const threads = await Promise.all(
        Array.from({ length: concurrency }, async () => {
          const res = await fetch(`${srv.url}/threads`, {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({ agent_id: "echo_agent" }),
          })
          const data = await res.json()
          return data.threadId
        }),
      )
      const start = performance.now()
      await Promise.all(
        threads.map(async (tid) => {
          const res = await fetch(`${srv.url}/threads/${tid}/messages`, {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({ role: "user", content: "ping" }),
          })
          if (res.status !== 202) {
            throw new Error(`Expected 202, got ${res.status}`)
          }
          await waitForThreadIdle(srv.url, apiKey, tid, 2)
        }),
      )
      return performance.now() - start
    }

    // Warmup concurrency 1
    await runBatch(1)
    const concurrencyResults = {}
    for (const level of [1, 5, 10]) {
      const samples = []
      for (let i = 0; i < 5; i += 1) {
        samples.push(await runBatch(level))
      }
      concurrencyResults[`threads_${level}`] = stats(samples)
    }

    const postLoadRssMiB = readRssMiB(srv.child.pid)
    return {
      startupMs: srv.startupMs,
      idleRssMiB,
      postLoadRssMiB,
      concurrency: concurrencyResults,
    }
  } finally {
    if (srv && srv.child.exitCode === null && srv.child.signalCode === null) {
      await stopChild(srv.child)
    }
    stub.server.close()
  }
}

const main = async () => {
  if (!existsSync(CLI_MAIN)) {
    throw new Error(`Missing built CLI at ${CLI_MAIN}. Run pnpm build from repo root first.`)
  }

  const tmp = mkdtempSync(path.join(os.tmpdir(), "spindle-bench-"))
  try {
    // Keep developer routing and persistent database settings out of the fixtures.
    process.env.SPINDLE_CONFIG = path.join(tmp, "config.toml")
    writeFileSync(process.env.SPINDLE_CONFIG, "")
    delete process.env.SPINDLE_ENCRYPTION_KEY
    delete process.env.SPINDLE_ENCRYPTION_KEY_FILE
    const keyFile = path.join(tmp, "key")
    writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 })

    // Prepare starter project
    runSync(process.execPath, [CLI_MAIN, "init", "demo"], { cwd: tmp })
    const demoDir = path.join(tmp, "demo")
    linkRuntimeDeps(demoDir)

    // Prepare package-api-expert fixture copy for multi-definition validate/types
    const expertDir = path.join(tmp, "package-api-expert")
    mkdirSync(expertDir, { recursive: true })
    runSync("cp", ["-R", `${path.join(EXAMPLES_DIR, "package-api-expert")}/.`, expertDir])
    linkRuntimeDeps(expertDir)
    symlinkSync(
      path.join(WEB_ROOT, "node_modules", "typescript"),
      path.join(expertDir, "node_modules", "typescript"),
      "dir",
    )

    const versionOut = runSync(process.execPath, [CLI_MAIN, "--version"]).stdout.trim()
    const bunCheck = spawnSync("bun", ["--version"], { encoding: "utf8" })
    const hasBun = !bunCheck.error && bunCheck.status === 0

    // 1. Cold CLI startup
    const coldStartupNode = measureSync(() => runSync(process.execPath, [CLI_MAIN, "--version"]), {
      warmup: 1,
      iterations: 9,
    })
    const coldStartupBun = hasBun
      ? measureSync(() => runSync("bun", [CLI_MAIN, "--version"]), { warmup: 1, iterations: 9 })
      : null

    // 2. Validation and typegen
    const validateDemo = measureSync(
      () => runSync(process.execPath, [CLI_MAIN, "validate", ".", "--list"], { cwd: demoDir }),
      {
        warmup: 1,
        iterations: 7,
      },
    )
    const typesDemo = measureSync(() => runSync(process.execPath, [CLI_MAIN, "types", "."], { cwd: demoDir }), {
      warmup: 1,
      iterations: 7,
    })
    const validateExpert = measureSync(
      () => runSync(process.execPath, [CLI_MAIN, "validate", ".", "--list"], { cwd: expertDir }),
      { warmup: 1, iterations: 7 },
    )

    // 3. Offline 2-step tool loop (:memory:)
    const offlineLoopMemory = measureSync(
      () =>
        runSync(
          process.execPath,
          [CLI_MAIN, "run", "demo", "--script", "scripts/sample.json", "-m", "Save status as ready"],
          { cwd: demoDir },
        ),
      { warmup: 1, iterations: 7 },
    )
    const offlineLoopMemoryBun = hasBun
      ? measureSync(
          () =>
            runSync("bun", [CLI_MAIN, "run", "demo", "--script", "scripts/sample.json", "-m", "Save status as ready"], {
              cwd: demoDir,
            }),
          { warmup: 1, iterations: 7 },
        )
      : null

    // 4. SQLite file-backed persistence overhead (same 2-step loop with --db + AES-256-GCM key)
    const fileDbPath = path.join(tmp, "file-loop.sqlite")
    const offlineLoopSqlite = measureSync(
      () =>
        runSync(
          process.execPath,
          [
            CLI_MAIN,
            "run",
            "demo",
            "--db",
            fileDbPath,
            "--script",
            "scripts/sample.json",
            "-m",
            "Save status as ready",
          ],
          { cwd: demoDir, env: { SPINDLE_ENCRYPTION_KEY_FILE: keyFile } },
        ),
      { warmup: 1, iterations: 7 },
    )

    // 5. Long thread histories
    const longHistories = await measureLongHistories(demoDir, tmp, keyFile, process.execPath)

    // 6. Idle server memory & independent thread concurrency
    const serverMetrics = await measureServerAndConcurrency(tmp, keyFile)

    const [cpu] = os.cpus()
    const report = {
      environment: {
        date: new Date().toISOString().slice(0, 10),
        platform: `${os.platform()} ${os.arch()} (${os.release()})`,
        cpu: cpu?.model ?? "unknown",
        cpuCores: os.cpus().length,
        memoryGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
        node: process.version,
        bun: hasBun ? bunCheck.stdout.trim() : null,
        spindle: versionOut,
      },
      results: {
        coldCliStartupNode: coldStartupNode,
        coldCliStartupBun: coldStartupBun,
        validateStarter: validateDemo,
        typesStarter: typesDemo,
        validatePackageApiExpert: validateExpert,
        offlineTwoStepLoopMemoryNode: offlineLoopMemory,
        offlineTwoStepLoopMemoryBun: offlineLoopMemoryBun,
        offlineTwoStepLoopSqliteFileNode: offlineLoopSqlite,
        longHistoryOneStepSendNode: longHistories,
        serverAndConcurrencyNode: serverMetrics,
      },
    }

    console.log(JSON.stringify(report, null, 2))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

await main()
