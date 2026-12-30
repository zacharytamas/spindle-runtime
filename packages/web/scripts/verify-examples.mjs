import { spawn, spawnSync } from "node:child_process"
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
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { resolveInstalledPackage } from "#web/examples/package-api-expert/lib/package-fs.ts"
import { typecheckSnippet } from "#web/examples/package-api-expert/lib/typecheck.ts"

const WEB_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const REPO_ROOT = path.resolve(WEB_ROOT, "../..")
const EXAMPLES_DIR = path.join(WEB_ROOT, "src", "examples")
const CLI_MAIN = path.join(REPO_ROOT, "packages", "runtime", "dist", "cli", "main.js")
const SPEC_DTS = path.join(
  REPO_ROOT,
  "packages",
  "runtime",
  "node_modules",
  "@standardagents",
  "spec",
  "dist",
  "index.d.ts",
)
const HERO_PATH = path.join(WEB_ROOT, "src", "components", "SpindleHero.astro")
const BUILDERS_DOC = path.join(WEB_ROOT, "src", "content", "docs", "reference", "spec-builders.md")
const THREAD_STATE_DOC = path.join(WEB_ROOT, "src", "content", "docs", "reference", "thread-state.md")

const buildEnv = (overrides) => {
  if (!overrides) {
    return process.env
  }
  return Object.fromEntries(Object.entries({ ...process.env, ...overrides }).filter(([, value]) => value !== undefined))
}

const runCommand = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: buildEnv(options.env),
    encoding: "utf8",
  })
  if (result.error) {
    throw result.error
  }
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(
      `Command failed (exit ${result.status}): ${command} ${args.join(" ")}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    )
  }
  return result
}

const runCli = (args, options = {}) =>
  runCommand(process.execPath, [CLI_MAIN, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env,
    allowFailure: options.allowFailure,
  })

const runCliAsync = (args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_MAIN, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: buildEnv(options.env),
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.on("error", reject)
    child.on("close", (status) => {
      if (!options.allowFailure && status !== 0) {
        reject(
          new Error(
            `Command failed (exit ${status}): spindle ${args.join(" ")}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
          ),
        )
        return
      }
      resolve({ status, stdout, stderr })
    })
  })

const assertContainsAll = (text, needles, context) => {
  for (const needle of needles) {
    if (!text.includes(needle)) {
      throw new Error(`${context}: expected output to include "${needle}", got:\n${text}`)
    }
  }
}

const assertContainsNone = (text, forbidden, context) => {
  for (const needle of forbidden) {
    if (text.includes(needle)) {
      throw new Error(`${context}: unexpected "${needle}" in output:\n${text}`)
    }
  }
}

const envWithoutTarget = (extra = {}) => ({ TARGET_REPO: undefined, ...extra })

const writeSyntheticPkg = (pkgDir, name, version, dts) => {
  mkdirSync(path.join(pkgDir, "dist"), { recursive: true })
  writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name, version, types: "dist/index.d.ts" }))
  writeFileSync(path.join(pkgDir, "dist/index.d.ts"), dts)
}

const writeLookupScript = (filePath, packageName, packageVersion, snippet, symbol, note) => {
  const responses = [
    { toolCalls: [{ name: "inspect_package", arguments: { packageName } }] },
    {
      toolCalls: [
        {
          name: "read_declaration",
          arguments: { packageName, relativePath: "dist/index.d.ts", startLine: 1, endLine: 20 },
        },
      ],
    },
    { toolCalls: [{ name: "verify_snippet", arguments: { code: snippet } }] },
    {
      toolCalls: [
        {
          name: "answer_api_question",
          arguments: {
            packageName,
            packageVersion,
            symbols: [symbol],
            citations: [{ file: "dist/index.d.ts", line: 1, note }],
            snippet,
            explanation: note,
          },
        },
      ],
    },
  ]
  writeFileSync(filePath, JSON.stringify({ responses }))
}

const createWorktreeFixture = (root) => {
  writeSyntheticPkg(
    path.join(root, "node_modules/parent-only-pkg"),
    "parent-only-pkg",
    "9.9.9",
    "export declare const fromParent: true;\n",
  )
  const repoDir = path.join(root, "repo")
  mkdirSync(repoDir, { recursive: true })
  runCommand("git", ["init", "-q"], { cwd: repoDir })
  writeFileSync(path.join(repoDir, "README.md"), "# synthetic\n")
  runCommand("git", ["add", "README.md"], { cwd: repoDir })
  runCommand("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init"], {
    cwd: repoDir,
  })
  runCommand("git", ["worktree", "add", "-q", "-b", "v1", "../wt-v1"], { cwd: repoDir })
  runCommand("git", ["worktree", "add", "-q", "-b", "v2", "../wt-v2"], { cwd: repoDir })

  const wtV1 = realpathSync(path.join(root, "wt-v1"))
  const wtV2 = realpathSync(path.join(root, "wt-v2"))
  const v1Dts = "export declare function createGreeting(name: string): string;\n"
  const v2Dts = [
    "export interface GreetingOptions { readonly name: string; readonly loud?: boolean; }",
    "export declare function formatGreeting(options: GreetingOptions): string;",
  ].join("\n")
  const subDts = "export declare function subVersion(): 3;\n"

  writeSyntheticPkg(path.join(wtV1, "node_modules/acme-greeter"), "acme-greeter", "1.0.0", v1Dts)
  writeSyntheticPkg(path.join(wtV2, "node_modules/acme-greeter"), "acme-greeter", "2.0.0", v2Dts)
  writeSyntheticPkg(path.join(wtV2, "packages/subpkg/node_modules/acme-subpkg"), "acme-subpkg", "3.0.0", subDts)

  const v1Snippet =
    'import { createGreeting } from "acme-greeter"\n\nexport const msg: string = createGreeting("world")'
  const v2Snippet =
    'import { formatGreeting } from "acme-greeter"\n\nexport const msg: string = formatGreeting({ name: "world", loud: true })'
  const subpkgSnippet = 'import { subVersion } from "acme-subpkg"\n\nexport const version: 3 = subVersion()'

  const v1Script = path.join(root, "v1-script.json")
  const v2Script = path.join(root, "v2-script.json")
  writeLookupScript(v1Script, "acme-greeter", "1.0.0", v1Snippet, "createGreeting", "v1 greeting API")
  writeLookupScript(v2Script, "acme-greeter", "2.0.0", v2Snippet, "formatGreeting", "v2 greeting API")

  return { root, wtV1, wtV2, v1Script, v2Script, v1Snippet, v2Snippet, subpkgSnippet }
}

const verifyWorktreeLookupAndCompile = (fixture, failures) => {
  const { wtV1, wtV2, v1Snippet, v2Snippet, subpkgSnippet } = fixture
  const pkgV1 = resolveInstalledPackage("acme-greeter", wtV1)
  const pkgV2 = resolveInstalledPackage("acme-greeter", wtV2)
  const leakedParent = resolveInstalledPackage("parent-only-pkg", wtV1)
  const subPkg = resolveInstalledPackage("acme-subpkg", path.join(wtV2, "packages/subpkg"))

  if (pkgV1?.version !== "1.0.0" || pkgV2?.version !== "2.0.0") {
    failures.push(`Worktree package versions mismatch: v1=${pkgV1?.version}, v2=${pkgV2?.version}`)
  }
  if (leakedParent !== null) {
    failures.push("resolveInstalledPackage leaked parent-only-pkg across .git worktree boundary")
  }
  if (subPkg?.version !== "3.0.0") {
    failures.push(`Expected acme-subpkg@3.0.0 inside subpkg, got ${subPkg?.version}`)
  }

  const checks = [
    ["v1 on wtV1", typecheckSnippet(v1Snippet, wtV1), true],
    ["v1 on wtV2", typecheckSnippet(v1Snippet, wtV2), false],
    ["v2 on wtV2", typecheckSnippet(v2Snippet, wtV2), true],
    ["v2 on wtV1", typecheckSnippet(v2Snippet, wtV1), false],
    ["subpkg on wtV2/packages/subpkg", typecheckSnippet(subpkgSnippet, path.join(wtV2, "packages/subpkg")), true],
  ]
  for (const [label, result, expected] of checks) {
    if (result.ok !== expected) {
      failures.push(`Expected ${label} typecheck ok=${expected}, got ${result.ok}`)
    }
  }
}

const verifyWorktreeRunAndAsk = (stagedExpertDir, fixture, failures) => {
  const { root, wtV1, wtV2, v1Script, v2Script } = fixture
  const runV2 = runCli(["run", "package_api_expert", "--dir", stagedExpertDir, "--script", v2Script, "-m", "Greet"], {
    cwd: wtV1,
    env: envWithoutTarget({ TARGET_REPO: wtV2 }),
  })
  assertContainsAll(runV2.stdout, ["acme-greeter@2.0.0", "formatGreeting"], "run v2 mismatched cwd")
  assertContainsNone(runV2.stdout, ["1.0.0", "createGreeting"], "run v2 mismatched cwd")
  assertContainsAll(runV2.stderr, ["state_stop_session"], "run v2 stderr")

  const runV1 = runCli(["run", "package_api_expert", "--dir", stagedExpertDir, "--script", v1Script, "-m", "Greet"], {
    cwd: wtV1,
    env: envWithoutTarget(),
  })
  assertContainsAll(runV1.stdout, ["acme-greeter@1.0.0", "createGreeting"], "run v1 cwd fallback")
  assertContainsNone(runV1.stdout, ["2.0.0", "formatGreeting"], "run v1 cwd fallback")

  const mismatchRun = runCli(
    ["run", "package_api_expert", "--dir", stagedExpertDir, "--script", v1Script, "-m", "Greet"],
    { cwd: wtV1, env: envWithoutTarget({ TARGET_REPO: wtV2 }), allowFailure: true },
  )
  if (mismatchRun.status === 0) {
    failures.push("Expected mismatched v1 script against wtV2 target to exit non-zero")
  }
  assertContainsAll(mismatchRun.stdout, ['"verified":false', "answer_api_question error:"], "run mismatch")

  const askScript = path.join(stagedExpertDir, "scripts/ask.mjs")
  const askV2 = runCommand(process.execPath, [askScript, "--workspace", wtV2, "--script", v2Script, "Greet"], {
    cwd: wtV1,
    env: envWithoutTarget({ TARGET_REPO: wtV1, SPINDLE_BIN: CLI_MAIN }),
  })
  assertContainsAll(askV2.stdout, ["acme-greeter@2.0.0", "formatGreeting"], "ask --workspace wtV2")
  assertContainsNone(askV2.stdout, ["1.0.0", "createGreeting"], "ask --workspace wtV2")

  const askV1 = runCommand(process.execPath, [askScript, "--workspace", wtV1, "--script", v1Script, "Greet"], {
    cwd: wtV2,
    env: envWithoutTarget({ TARGET_REPO: wtV2, SPINDLE_BIN: CLI_MAIN }),
  })
  assertContainsAll(askV1.stdout, ["acme-greeter@1.0.0", "createGreeting"], "ask --workspace wtV1")
  assertContainsNone(askV1.stdout, ["2.0.0", "formatGreeting"], "ask --workspace wtV1")

  const askEnv = runCommand(process.execPath, [askScript, "--script", v2Script, "Greet"], {
    cwd: wtV1,
    env: envWithoutTarget({ TARGET_REPO: wtV2, SPINDLE_BIN: CLI_MAIN }),
  })
  assertContainsAll(askEnv.stdout, ["acme-greeter@2.0.0", "formatGreeting"], "ask TARGET_REPO fallback")

  const askCwd = runCommand(process.execPath, [askScript, "--script", v1Script, "Greet"], {
    cwd: wtV1,
    env: envWithoutTarget({ SPINDLE_BIN: CLI_MAIN }),
  })
  assertContainsAll(askCwd.stdout, ["acme-greeter@1.0.0", "createGreeting"], "ask cwd fallback")

  const askMissing = runCommand(
    process.execPath,
    [askScript, "--workspace", path.join(root, "does-not-exist"), "--script", v1Script, "Greet"],
    { cwd: wtV1, env: envWithoutTarget({ SPINDLE_BIN: CLI_MAIN }), allowFailure: true },
  )
  if (askMissing.status === 0) {
    failures.push("ask.mjs should exit non-zero when --workspace does not exist")
  }
}

const chooseMockToolCall = (messages, fixture) => {
  const userMessage = messages.find((msg) => msg.role === "user")?.content ?? ""
  const packageName = userMessage.includes("acme-subpkg") ? "acme-subpkg" : "acme-greeter"
  const toolMessages = messages.filter((msg) => msg.role === "tool")

  if (toolMessages.length === 0) {
    return { name: "inspect_package", arguments: { packageName } }
  }
  if (toolMessages.length === 1) {
    return {
      name: "read_declaration",
      arguments: { packageName, relativePath: "dist/index.d.ts", startLine: 1, endLine: 20 },
    }
  }
  const inspectPayload = JSON.parse(toolMessages[0].content)
  const readPayload = JSON.parse(toolMessages[1].content)
  const decl = readPayload.content ?? ""
  let snippet = fixture.v1Snippet
  let symbol = "createGreeting"
  if (packageName === "acme-subpkg") {
    snippet = fixture.subpkgSnippet
    symbol = "subVersion"
  } else if (decl.includes("formatGreeting")) {
    snippet = fixture.v2Snippet
    symbol = "formatGreeting"
  }
  if (toolMessages.length === 2) {
    return { name: "verify_snippet", arguments: { code: snippet } }
  }
  return {
    name: "answer_api_question",
    arguments: {
      packageName,
      packageVersion: inspectPayload.version,
      symbols: [symbol],
      citations: [{ file: "dist/index.d.ts", line: 1, note: `Declares ${symbol}` }],
      snippet,
      explanation: `Verified ${packageName}@${inspectPayload.version}.`,
    },
  }
}

const closeHttpServer = (server) =>
  new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })

const startMockOpenRouterServer = (fixture) =>
  new Promise((resolve, reject) => {
    let requestCount = 0
    const server = createServer((req, res) => {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end()
        return
      }
      requestCount += 1
      const chunks = []
      req.on("data", (chunk) => chunks.push(chunk))
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        const call = chooseMockToolCall(body.messages ?? [], fixture)
        res.writeHead(200, { "content-type": "text/event-stream" })
        const callChunk = {
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }
        const finishChunk = {
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }
        res.write(`data: ${JSON.stringify(callChunk)}\n\n`)
        res.write(`data: ${JSON.stringify(finishChunk)}\n\n`)
        res.end("data: [DONE]\n\n")
      })
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      const close = () => closeHttpServer(server)
      resolve({ port, getRequestCount: () => requestCount, close })
    })
  })

const runMcpSession = async ({ workspace, launchCwd, env, checkList, expectInclude, expectExclude }) => {
  const child = spawn(process.execPath, [CLI_MAIN, "mcp", "--workspace", workspace, "--timeout", "30"], {
    cwd: launchCwd,
    env: buildEnv(env),
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stdoutBuf = ""
  let stderrBuf = ""
  const responses = new Map()
  const waiters = new Map()

  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk
    const lines = stdoutBuf.split("\n")
    stdoutBuf = lines.pop() ?? ""
    for (const line of lines) {
      if (line.trim().length === 0) {
        continue
      }
      const parsed = JSON.parse(line)
      if (parsed.id !== undefined) {
        responses.set(parsed.id, parsed)
        waiters.get(parsed.id)?.(parsed)
      }
    }
  })
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk
  })

  const waitResponse = (id) => {
    if (responses.has(id)) {
      return Promise.resolve(responses.get(id))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`MCP timeout waiting for id=${id}\nSTDERR:\n${stderrBuf}`)),
        15_000,
      )
      waiters.set(id, (msg) => {
        clearTimeout(timer)
        waiters.delete(id)
        resolve(msg)
      })
    })
  }
  const send = (payload) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`)

  try {
    send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "verify", version: "1" } },
    })
    await waitResponse(1)
    send({ method: "notifications/initialized", params: {} })
    if (checkList) {
      send({ id: 2, method: "tools/list", params: {} })
      const listed = await waitResponse(2)
      if (!listed.result?.tools?.some((tool) => tool.name === "ask_package")) {
        throw new Error(`Expected ask_package in MCP tools/list: ${JSON.stringify(listed)}`)
      }
    }
    send({
      id: 3,
      method: "tools/call",
      params: { name: "ask_package", arguments: { message: "How do I greet in acme-greeter?" } },
    })
    const called = await waitResponse(3)
    const text = called.result?.content?.[0]?.text ?? ""
    if (called.result?.isError) {
      throw new Error(`MCP tools/call failed: ${text}`)
    }
    assertContainsAll(text, expectInclude, `mcp ${workspace}`)
    assertContainsNone(text, expectExclude, `mcp ${workspace}`)
    child.stdin.end()
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (status) => resolve(status))
    })
    if (code !== 0) {
      throw new Error(`spindle mcp exited with ${code}\nSTDERR:\n${stderrBuf}`)
    }
  } finally {
    if (!child.killed) {
      child.kill("SIGKILL")
    }
  }
}

const verifyWorktreeInvokeAndMcp = async (stagedExpertDir, fixture, mockServer, failures) => {
  const { root, wtV1, wtV2 } = fixture
  const configPath = path.join(root, "spindle.toml")
  writeFileSync(
    configPath,
    [
      "[providers.local_mock]",
      'type = "openrouter"',
      `base_url = "http://127.0.0.1:${mockServer.port}/v1"`,
      'api_key_env = "LOCAL_MOCK_KEY"',
      "",
      "[[routes]]",
      'provider = "openrouter"',
      'model = "openai/gpt-4.1-mini"',
      'via = "local_mock"',
      "",
      "[tools.ask_package]",
      `project = ${JSON.stringify(stagedExpertDir)}`,
      'agent = "package_api_expert"',
      'description = "Verify installed APIs"',
      'config_id = "example.package_api_expert"',
      'completion = "session"',
    ].join("\n"),
  )
  const baseEnv = { SPINDLE_CONFIG: configPath, LOCAL_MOCK_KEY: "mock-key" }

  const described = JSON.parse(
    runCli(["tools", "describe", "ask_package", "--json"], { env: envWithoutTarget(baseEnv) }).stdout,
  )
  if (described.name !== "ask_package" || !described.inputSchema?.required?.includes("message")) {
    failures.push(`Unexpected tools describe output: ${JSON.stringify(described)}`)
  }

  const invV2Res = await runCliAsync(
    ["invoke", "ask_package", "--workspace", wtV2, "--json", "-m", "How do I greet in acme-greeter?"],
    { cwd: wtV1, env: envWithoutTarget({ ...baseEnv, TARGET_REPO: wtV1 }) },
  )
  const invV2 = JSON.parse(invV2Res.stdout)
  if (!invV2.ok) {
    failures.push(`invoke wtV2 failed: ${JSON.stringify(invV2)}`)
  }
  assertContainsAll(invV2.text ?? "", ["acme-greeter@2.0.0", "formatGreeting"], "invoke wtV2")
  assertContainsNone(invV2.text ?? "", ["1.0.0", "createGreeting"], "invoke wtV2")

  const invV1Res = await runCliAsync(
    ["invoke", "ask_package", "--workspace", wtV1, "--json", "-m", "How do I greet in acme-greeter?"],
    { cwd: wtV2, env: envWithoutTarget({ ...baseEnv, TARGET_REPO: wtV2 }) },
  )
  const invV1 = JSON.parse(invV1Res.stdout)
  if (!invV1.ok) {
    failures.push(`invoke wtV1 failed: ${JSON.stringify(invV1)}`)
  }
  assertContainsAll(invV1.text ?? "", ["acme-greeter@1.0.0", "createGreeting"], "invoke wtV1")
  assertContainsNone(invV1.text ?? "", ["2.0.0", "formatGreeting"], "invoke wtV1")

  const agentsTomlPath = path.join(wtV2, "agents.toml")
  writeFileSync(agentsTomlPath, '[agents."example.package_api_expert"]\npackageDir = "packages/subpkg"\n')
  const invSubRes = await runCliAsync(
    ["invoke", "ask_package", "--workspace", wtV2, "--json", "-m", "How do I check acme-subpkg?"],
    { cwd: wtV1, env: envWithoutTarget({ ...baseEnv, TARGET_REPO: wtV1 }) },
  )
  const invSub = JSON.parse(invSubRes.stdout)
  assertContainsAll(invSub.text ?? "", ["acme-subpkg@3.0.0", "subVersion"], "invoke subpkg")

  writeFileSync(agentsTomlPath, '[agents."example.package_api_expert"]\npackageDir = "../wt-v1"\n')
  const beforeCount = mockServer.getRequestCount()
  const invEscape = await runCliAsync(
    ["invoke", "ask_package", "--workspace", wtV2, "--json", "-m", "How do I greet in acme-greeter?"],
    { cwd: wtV1, env: envWithoutTarget({ ...baseEnv, TARGET_REPO: wtV1 }), allowFailure: true },
  )
  const parsedEscape = JSON.parse(invEscape.stdout)
  if (
    invEscape.status === 0 ||
    parsedEscape.ok ||
    parsedEscape.code !== "invalid_config" ||
    mockServer.getRequestCount() !== beforeCount
  ) {
    failures.push(`Expected invalid_config with zero model calls for escaping packageDir, got ${invEscape.stdout}`)
  }
  rmSync(agentsTomlPath, { force: true })

  await runMcpSession({
    workspace: wtV2,
    launchCwd: wtV1,
    env: envWithoutTarget({ ...baseEnv, TARGET_REPO: wtV1 }),
    checkList: true,
    expectInclude: ["acme-greeter@2.0.0", "formatGreeting"],
    expectExclude: ["1.0.0", "createGreeting"],
  })
  await runMcpSession({
    workspace: wtV1,
    launchCwd: wtV2,
    env: envWithoutTarget({ ...baseEnv, TARGET_REPO: wtV2 }),
    checkList: false,
    expectInclude: ["acme-greeter@1.0.0", "createGreeting"],
    expectExclude: ["2.0.0", "formatGreeting"],
  })
}

const verifyStagedTypegenAndTsc = (stagedExpertDir) => {
  writeFileSync(
    path.join(stagedExpertDir, "package.json"),
    JSON.stringify({ name: "package-api-expert", private: true, type: "module" }, null, 2),
  )
  writeFileSync(
    path.join(stagedExpertDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          allowImportingTsExtensions: true,
          types: ["node"],
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["agents/**/*.ts", "lib/**/*.ts", ".agents/types.d.ts"],
      },
      null,
      2,
    ),
  )
  runCli(["types", stagedExpertDir])
  runCli(["types", stagedExpertDir, "--check"])
  const tscEntry = path.join(WEB_ROOT, "node_modules", "typescript", "bin", "tsc")
  runCommand(process.execPath, [tscEntry, "--noEmit", "-p", path.join(stagedExpertDir, "tsconfig.json")], {
    cwd: stagedExpertDir,
  })
}

const verifyPackageWorktrees = async (stagedExpertDir, failures) => {
  verifyStagedTypegenAndTsc(stagedExpertDir)
  const root = mkdtempSync(path.join(os.tmpdir(), "spindle-web-worktrees-"))
  const fixture = createWorktreeFixture(root)
  const mockServer = await startMockOpenRouterServer(fixture)
  try {
    verifyWorktreeLookupAndCompile(fixture, failures)
    verifyWorktreeRunAndAsk(stagedExpertDir, fixture, failures)
    await verifyWorktreeInvokeAndMcp(stagedExpertDir, fixture, mockServer, failures)
  } finally {
    await mockServer.close()
    rmSync(root, { recursive: true, force: true })
  }
}

const verifySnippetTypes = (failures) => {
  for (const code of ["type API = any", "type API = Record<string, any>", "type API = string | any"]) {
    const result = typecheckSnippet(code)
    const [diagnostic] = result.diagnostics
    if (result.ok || diagnostic?.column !== code.indexOf("any") + 1 || !diagnostic.message.includes("Explicit `any`")) {
      failures.push(`Expected an explicit any diagnostic at the type in ${code}`)
    }
  }
  const valid = typecheckSnippet('const any = { any: "any" } // type API = any', WEB_ROOT)
  if (!valid.ok) {
    failures.push("Only an any type should fail, not identifiers, property names, literals or comments")
  }
  // The runtime package uses TypeScript 7, which includes no @types package on its own.
  const previousTarget = process.env.TARGET_REPO
  let builtin
  process.env.TARGET_REPO = path.join(REPO_ROOT, "packages", "runtime")
  try {
    builtin = typecheckSnippet('import fs from "node:fs"\nexport const text = fs.readFileSync("a.txt", "utf8")')
  } finally {
    if (previousTarget === undefined) {
      delete process.env.TARGET_REPO
    } else {
      process.env.TARGET_REPO = previousTarget
    }
  }
  if (!builtin.ok) {
    failures.push(`A Node built-in import should pass, got: ${builtin.diagnostics[0]?.message}`)
  }
}

const verifyPackageGrader = (dir, env, failures) => {
  const fixture = path.join(dir, "scripts/effect-context-service.json")
  const { responses } = JSON.parse(readFileSync(fixture, "utf8"))
  const script = path.join(dir, "grade.json")
  const grade = (steps) => {
    writeFileSync(script, JSON.stringify({ responses: steps }))
    return spawnSync(process.execPath, ["eval/run.mjs", "."], {
      cwd: dir,
      env: {
        ...process.env,
        ...env,
        EVAL_AGENT: "package_api_expert",
        EVAL_PACKAGE: "effect",
        EVAL_SCRIPT: script,
        SPINDLE_BIN: CLI_MAIN,
      },
      encoding: "utf8",
    })
  }

  const calls = responses.flatMap((step) => step.toolCalls)
  // A single assistant message can request the lookup, verification, and answer in order.
  const combined = grade([{ toolCalls: calls }])
  if (combined.status !== 0) {
    failures.push(`Same-step checks should pass: ${combined.error ?? combined.stderr}`)
  }

  // An inverted range must not supply successful lookup evidence for a later answer.
  const read = calls.find((call) => call.name === "read_declaration")
  read.arguments.endLine = read.arguments.startLine - 1
  const inverted = grade(responses)
  if (inverted.status !== 1 || !inverted.stderr.includes("expected a declaration lookup for effect")) {
    failures.push(`Inverted declaration range should fail grading: ${inverted.error ?? inverted.stderr}`)
  }
}

const verifyJsonArrayFile = (filePath) => {
  const parsed = JSON.parse(readFileSync(filePath, "utf8"))
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`Expected non-empty JSON array in ${filePath}`)
  }
}

const verifyExampleProjects = async (failures) => {
  const checks = [
    {
      name: "first-tool",
      expectedAgents: ["converter"],
      runs: [
        {
          agent: "converter",
          script: "scripts/convert-20c.json",
          message: "Convert 20C to Fahrenheit",
          expectStdout: ["68"],
        },
      ],
      jsonFiles: [],
    },
    {
      name: "subagent-demo",
      expectedAgents: ["lead", "researcher"],
      runs: [
        {
          agent: "lead",
          script: "scripts/parent-child.json",
          message: "Summarize lunar tides",
          expectStdout: ["lunar and solar gravitational cycles"],
        },
      ],
      jsonFiles: [],
    },
    {
      name: "refund-triage",
      expectedAgents: ["refund_triage"],
      runs: [
        {
          agent: "refund_triage",
          script: "scripts/approve-ord-1001.json",
          message: "Customer asks for a refund on order ORD-1001.",
          expectStdout: ["ORD-1001", "approved"],
        },
      ],
      jsonFiles: ["eval/cases.json", "eval/models.json"],
    },
    {
      name: "package-api-expert",
      expectedAgents: ["package_api_expert", "effect_v4_expert"],
      env: { TARGET_REPO: path.join(REPO_ROOT, "packages", "runtime") },
      runs: [
        {
          agent: "package_api_expert",
          script: "scripts/effect-context-service.json",
          message: "How do I define a service in effect?",
          expectStdout: ["Context.Service"],
        },
        {
          agent: "package_api_expert",
          script: "scripts/reject-unverified-then-fix.json",
          message: "How do I define a service in effect?",
          expectStdout: ["Context.Service"],
        },
      ],
      jsonFiles: ["eval/cases.json", "eval/models.json"],
    },
  ]

  const tempStageRoot = mkdtempSync(path.join(os.tmpdir(), "spindle-web-examples-"))
  const stagedExamplesDir = path.join(tempStageRoot, "examples")
  const stagedNodeModules = path.join(tempStageRoot, "node_modules")
  let runCount = 0

  try {
    cpSync(EXAMPLES_DIR, stagedExamplesDir, { recursive: true })
    mkdirSync(stagedNodeModules, { recursive: true })
    symlinkSync(
      path.join(REPO_ROOT, "packages", "runtime", "node_modules", "@standardagents"),
      path.join(stagedNodeModules, "@standardagents"),
      "dir",
    )
    symlinkSync(
      path.join(REPO_ROOT, "packages", "runtime", "node_modules", "zod"),
      path.join(stagedNodeModules, "zod"),
      "dir",
    )
    symlinkSync(path.join(REPO_ROOT, "packages", "runtime"), path.join(stagedNodeModules, "spindle-runtime"), "dir")

    symlinkSync(path.join(WEB_ROOT, "node_modules", "typescript"), path.join(stagedNodeModules, "typescript"), "dir")
    const rootTypesDir = path.join(REPO_ROOT, "node_modules", "@types")
    if (existsSync(rootTypesDir)) {
      symlinkSync(rootTypesDir, path.join(stagedNodeModules, "@types"), "dir")
    }

    for (const example of checks) {
      const dir = path.join(stagedExamplesDir, example.name)
      try {
        const validateRes = runCli(["validate", dir, "--list"], { env: example.env })
        assertContainsAll(validateRes.stdout, example.expectedAgents, `${example.name} validate`)
        for (const run of example.runs) {
          const scriptPath = path.join(dir, run.script)
          const runRes = runCli(["run", run.agent, "--dir", dir, "--script", scriptPath, "-m", run.message], {
            env: example.env,
          })
          assertContainsAll(runRes.stdout, run.expectStdout, `${example.name} run (${run.script})`)
          runCount += 1
        }
        if (example.name === "package-api-expert") {
          verifyPackageGrader(dir, example.env, failures)
          await verifyPackageWorktrees(dir, failures)
        }
        for (const relJson of example.jsonFiles) {
          verifyJsonArrayFile(path.join(dir, relJson))
        }
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
    }
  } finally {
    rmSync(tempStageRoot, { recursive: true, force: true })
  }
  return { exampleCount: checks.length, runCount }
}

const verifyHeroMatchesInit = (failures) => {
  const heroSource = readFileSync(HERO_PATH, "utf8")
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "spindle-web-hero-"))
  try {
    runCli(["init", "demo"], { cwd: tempRoot })
    const demoDir = path.join(tempRoot, "demo")
    const templateFiles = ["agents/agents/demo.ts", "agents/prompts/demo.ts", "agents/tools/save_note.ts"]
    for (const relFile of templateFiles) {
      const expected = readFileSync(path.join(demoDir, relFile), "utf8").trim()
      if (!heroSource.includes(expected)) {
        failures.push(`${HERO_PATH}: does not match current \`spindle init demo\` output for ${relFile}`)
      }
    }

    const demoNm = path.join(demoDir, "node_modules")
    mkdirSync(demoNm, { recursive: true })
    symlinkSync(
      path.join(REPO_ROOT, "packages", "runtime", "node_modules", "@standardagents"),
      path.join(demoNm, "@standardagents"),
      "dir",
    )
    symlinkSync(path.join(REPO_ROOT, "packages", "runtime", "node_modules", "zod"), path.join(demoNm, "zod"), "dir")
    symlinkSync(path.join(REPO_ROOT, "packages", "runtime"), path.join(demoNm, "spindle-runtime"), "dir")

    const runRes = runCli(["run", "demo", "--script", "scripts/sample.json", "-m", "Save status as ready"], {
      cwd: demoDir,
    })
    for (const line of runRes.stdout.trim().split(/\r?\n/u)) {
      if (!heroSource.includes(`# ${line}`)) {
        failures.push(`${HERO_PATH}: offline terminal block missing real CLI stdout line "${line}"`)
      }
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

const extractDocSymbols = (markdownPath) => {
  const content = readFileSync(markdownPath, "utf8")
  const symbols = new Set()
  const lines = content.split(/\r?\n/u)
  let inTable = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith("## ")) {
      for (const match of trimmed.matchAll(/`(?<token>[A-Za-z_][A-Za-z0-9_]*)(?:\([^`]*\))?`/gu)) {
        const { token } = match.groups ?? {}
        if (token) {
          symbols.add(token)
        }
      }
    }

    if (!trimmed.startsWith("|")) {
      inTable = false
      continue
    }

    if (/^\|\s*---/u.test(trimmed)) {
      inTable = true
      continue
    }

    if (!inTable) {
      continue
    }

    const cells = trimmed.split("|")
    const firstCell = cells[1] ?? ""
    for (const match of firstCell.matchAll(/`(?<token>[A-Za-z_][A-Za-z0-9_]*)(?:\([^`]*\))?`/gu)) {
      const { token } = match.groups ?? {}
      if (token) {
        symbols.add(token)
      }
    }
  }

  return [...symbols].toSorted()
}

const verifySpecSymbols = (failures) => {
  const dts = readFileSync(SPEC_DTS, "utf8")
  const extraSymbols = ["providerEnv", "providerValue", "providerConst"]
  const docPaths = [BUILDERS_DOC, THREAD_STATE_DOC]
  let checkedCount = 0

  for (const docPath of docPaths) {
    for (const symbol of extractDocSymbols(docPath)) {
      checkedCount += 1
      const pattern = new RegExp(`\\b${symbol}\\b`, "u")
      if (!pattern.test(dts)) {
        failures.push(`${docPath}: documented symbol "${symbol}" not found in ${SPEC_DTS}`)
      }
    }
  }

  for (const symbol of extraSymbols) {
    checkedCount += 1
    const pattern = new RegExp(`\\b${symbol}\\b`, "u")
    if (!pattern.test(dts)) {
      failures.push(`Extra builder helper "${symbol}" not found in ${SPEC_DTS}`)
    }
  }

  return checkedCount
}

const main = async () => {
  if (!existsSync(CLI_MAIN)) {
    console.error(`FAIL: Missing compiled CLI at ${CLI_MAIN}. Run pnpm build in the repository root first.`)
    process.exitCode = 1
    return
  }
  if (!existsSync(SPEC_DTS)) {
    console.error(`FAIL: Missing @standardagents/spec declarations at ${SPEC_DTS}.`)
    process.exitCode = 1
    return
  }

  const failures = []
  verifySnippetTypes(failures)
  const { exampleCount, runCount } = await verifyExampleProjects(failures)
  verifyHeroMatchesInit(failures)
  const symbolCount = verifySpecSymbols(failures)

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`FAIL: ${failure}`)
    }
    process.exitCode = 1
    return
  }

  console.log(
    `verify-examples: OK (${exampleCount} projects validated, ${runCount} scripted runs passed, package grader checks passed, worktree CLI/MCP checks passed, hero matches init demo, ${symbolCount} spec symbols verified)`,
  )
}

await main()
