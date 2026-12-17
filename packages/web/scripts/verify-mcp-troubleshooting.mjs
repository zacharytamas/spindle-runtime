import { spawn, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const WEB_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const REPO_ROOT = path.resolve(WEB_ROOT, "../..")
const CLI_MAIN = path.join(REPO_ROOT, "packages", "runtime", "dist", "cli", "main.js")
const TROUBLESHOOTING_DOC = path.join(WEB_ROOT, "src", "content", "docs", "guides", "troubleshooting.mdx")
const FORBIDDEN_LEAKS = [
  "bad-secret",
  "private-caller-val",
  "secret-val",
  "private upstream 429 details",
  "secret load boom",
]

const assertEq = (actual, expected, context) => {
  if (actual !== expected) {
    throw new Error(`${context}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const assertContainsAll = (text, needles, context) => {
  for (const needle of needles) {
    if (!text.includes(needle)) {
      throw new Error(`${context}: expected output to include ${JSON.stringify(needle)}`)
    }
  }
}

const assertSafeOutput = (value, context) => {
  const serialized = typeof value === "string" ? value : JSON.stringify(value)
  for (const secret of FORBIDDEN_LEAKS) {
    if (serialized.includes(secret)) {
      throw new Error(`${context}: leaked forbidden value ${JSON.stringify(secret)}`)
    }
  }
}

const runCliRaw = (args, env = {}) => {
  const result = spawnSync(process.execPath, [CLI_MAIN, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, OPENROUTER_API_KEY: "", ...env },
    encoding: "utf8",
  })
  if (result.error) {
    throw result.error
  }
  return result
}

const assertCliFailure = (args, env, expectedStderr, context) => {
  const result = runCliRaw(args, env)
  assertEq(result.status, 1, `${context} exit`)
  assertContainsAll(result.stderr, [expectedStderr], `${context} stderr`)
  return result
}

const assertTextMatch = (actual, expected, context, exact) => {
  if (exact) {
    assertEq(actual, expected, context)
  } else {
    assertContainsAll(actual, [expected], context)
  }
}

const assertRpcError = (res, expectedCode, expectedMessage, context, exact = true) => {
  assertEq(res.error?.code, expectedCode, `${context} code`)
  assertTextMatch(res.error?.message ?? "", expectedMessage, `${context} message`, exact)
  assertSafeOutput(res, context)
  return JSON.stringify(res)
}

const assertToolError = (res, expectedText, context, exact = true) => {
  assertEq(res.result?.isError, true, `${context} isError`)
  const [block] = res.result?.content ?? []
  assertTextMatch(block?.text ?? "", expectedText, `${context} text`, exact)
  assertSafeOutput(res, context)
  return JSON.stringify(res)
}

const recordToolErrors = async (mcp, cases, captured, label) => {
  for (const [id, name, args, expectedText, record] of cases) {
    const wire = assertToolError(
      await mcp.rpc(id, "tools/call", { name, arguments: args }),
      expectedText,
      `${label} ${id}`,
    )
    if (record) {
      captured.push(wire)
    }
  }
}

const assertDescribeFailure = (alias, env, expectedMessage, context) => {
  const result = runCliRaw(["tools", "describe", alias, "--json"], env)
  assertEq(result.status, 1, `${context} exit`)
  assertEq(JSON.parse(result.stdout).message, expectedMessage, `${context} msg`)
  return result.stdout.trim()
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const waitForCondition = async (predicate, label, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) {
      return value
    }
    await delay(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const writeMcpFile = (root, relPath, content) => {
  const fullPath = path.join(root, relPath)
  mkdirSync(path.dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content)
  return fullPath
}

const lookupPromptSource = (withInput) => {
  const inputField = withInput ? "input: z.strictObject({ workspace: z.string(), limit: z.number() })" : ""
  return `import { z } from "zod"
export default {
  name: "lookup_prompt",
  model: "echo",
  toolDescription: "Lookup prompt",
  includeChat: true,
  requiredSchema: z.object({ workspace: z.string(), config: z.object({ format: z.string() }), ${inputField} }),
  prompt: [{ type: "env", property: "config" }],
}`
}

const buildEchoModelSource = (reqFile, blockedPidFile) => `import { appendFileSync, writeFileSync } from "node:fs"
import { ProviderError } from "@standardagents/spec"
export default {
  name: "echo",
  model: "echo",
  provider: () => ({
    name: "synthetic",
    specificationVersion: "1",
    async generate() { throw new Error("stream only") },
    async stream({ messages }) {
      const task = messages.at(-1).content
      appendFileSync(${JSON.stringify(reqFile)}, task + "\\n")
      if (task === "provider_error") { throw new ProviderError("private upstream 429 details", "rate_limit", 429) }
      if (task === "block") {
        writeFileSync(${JSON.stringify(blockedPidFile)}, String(process.pid))
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)
      }
      const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
      let cfg = "none"
      try { cfg = JSON.parse(messages[0].content).format ?? "none" } catch {}
      return (async function* () {
        if (task === "finish_session") {
          yield { type: "tool-call-start", id: "1", name: "finish" }
          yield { type: "tool-call-done", id: "1", arguments: { text: cfg + ":finished" } }
          yield { type: "finish", finishReason: "tool_calls", usage }
          return
        }
        yield { type: "content-delta", delta: cfg + ":" + task }
        yield { type: "finish", finishReason: "stop", usage }
      })()
    },
  }),
}`

const linkPackages = (projDir) => {
  const nmDir = path.join(projDir, "node_modules")
  mkdirSync(nmDir, { recursive: true })
  const links = [
    ["packages/runtime/node_modules/@standardagents", "@standardagents"],
    ["packages/runtime/node_modules/zod", "zod"],
    ["packages/runtime", "spindle-runtime"],
  ]
  for (const [srcRel, destName] of links) {
    symlinkSync(path.join(REPO_ROOT, srcRel), path.join(nmDir, destName), "dir")
  }
}

const writeFixtureFiles = (root, reqFile, blockedPidFile) => {
  const entries = [
    ["proj/package.json", JSON.stringify({ name: "mcp-probe", private: true, type: "module" })],
    ["proj/agents/models/echo.ts", buildEchoModelSource(reqFile, blockedPidFile)],
    [
      "proj/agents/models/or_model.ts",
      'import { openrouter } from "spindle-runtime"\nexport default { name: "or_model", model: "openai/gpt-4.1-mini", provider: openrouter }',
    ],
    [
      "proj/agents/tools/finish.ts",
      'import { z } from "zod"\nexport default { description: "Finish", args: z.object({ text: z.string() }), execute: async (state, { text }) => { await state.stopSession({ result: text }); return { status: "success", result: "ok" } } }',
    ],
    [
      "proj/agents/agents/child_human.ts",
      'export default { name: "child_human", sideA: { prompt: "child_prompt" }, sideB: { human: true } }',
    ],
    [
      "proj/agents/prompts/child_prompt.ts",
      'export default { name: "child_prompt", model: "echo", toolDescription: "Child", prompt: "Ask" }',
    ],
    [
      "proj/agents/hooks/spawn_on_create.ts",
      'export default { id: "spawn_on_create", hook: "after_thread_created", execute: async (state) => { await state.invokeTool("subagent_create", { agent: "child_human", name: "one", arguments: { topic: "q" } }) } }',
    ],
    [
      "proj/agents/prompts/ask_prompt.ts",
      'import { z } from "zod"\nexport default { name: "ask_prompt", model: "echo", toolDescription: "Ask", includeChat: true, tools: ["finish"], requiredSchema: z.object({ workspace: z.string(), config: z.object({ format: z.string() }) }), prompt: [{ type: "env", property: "config" }] }',
    ],
    [
      "proj/agents/prompts/or_prompt.ts",
      'export default { name: "or_prompt", model: "or_model", toolDescription: "OR", prompt: "Hello" }',
    ],
    [
      "proj/agents/prompts/ask_child_prompt.ts",
      'export default { name: "ask_child_prompt", model: "echo", toolDescription: "Start child", prompt: "Start child" }',
    ],
    ["proj/agents/prompts/lookup_prompt.ts", lookupPromptSource(true)],
    [
      "proj/agents/agents/ask_reply.ts",
      'export default { name: "ask_reply", toolDescription: "Ask reply", sideA: { prompt: "ask_prompt" }, sideB: { human: true } }',
    ],
    [
      "proj/agents/agents/ask_session.ts",
      'export default { name: "ask_session", toolDescription: "Ask session", sideA: { prompt: "ask_prompt" }, sideB: { human: true } }',
    ],
    [
      "proj/agents/agents/lookup.ts",
      'export default { name: "lookup", toolDescription: "Lookup", sideA: { prompt: "lookup_prompt" }, sideB: { human: true } }',
    ],
    [
      "proj/agents/agents/ask_or.ts",
      'export default { name: "ask_or", toolDescription: "Ask OR", sideA: { prompt: "or_prompt" }, sideB: { human: true } }',
    ],
    [
      "proj/agents/agents/ask_hook_child.ts",
      'export default { name: "ask_hook_child", toolDescription: "Ask child", hooks: ["spawn_on_create"], sideA: { prompt: "ask_child_prompt", subagents: [{ agent: "child_human", blocking: true, initUserMessageProperty: "topic" }] }, sideB: { human: true } }',
    ],
    ["work/agents.toml", '[agents."example.expert"]\nformat = "brief"\n'],
  ]
  for (const [relPath, content] of entries) {
    writeMcpFile(root, relPath, content)
  }
}

const setupMcpFixture = (root) => {
  const projDir = path.join(root, "proj")
  const reqFile = path.join(root, "requests.txt")
  const blockedPidFile = path.join(root, "blocked.pid")
  linkPackages(projDir)
  writeFixtureFiles(root, reqFile, blockedPidFile)
  const aliases = [
    ["ask_reply", "ask_reply", 'config_id = "example.expert"\ncompletion = "reply"'],
    ["ask_session", "ask_session", 'config_id = "example.expert"\ncompletion = "session"'],
    ["lookup", "lookup", 'config_id = "example.expert"\ninput = "structured"\ncompletion = "reply"'],
    ["ask_or", "ask_or", 'completion = "reply"'],
    ["ask_hook_child", "ask_hook_child", 'completion = "session"'],
  ]
  const opConfig = writeMcpFile(
    root,
    "operator.toml",
    aliases
      .map(
        ([alias, agent, extra]) =>
          `[tools.${alias}]\nproject = ${JSON.stringify(projDir)}\nagent = "${agent}"\n${extra}`,
      )
      .join("\n\n"),
  )
  return { projDir, workDir: path.join(root, "work"), opConfig, reqFile, blockedPidFile }
}

const completeJsonLines = (text) => {
  const parts = text.split(/\r?\n/u)
  parts.pop()
  return parts.filter(Boolean).map((line) => JSON.parse(line))
}

const checkSplitLineFraming = () => {
  assertEq(completeJsonLines('{"id":1').length, 0, "incomplete chunk ignored")
  assertEq(JSON.stringify(completeJsonLines('{"id":1}\n{"id":2')), '[{"id":1}]', "trailing fragment buffered")
  assertEq(JSON.stringify(completeJsonLines('{"id":1}\r\n{"id":2}\n')), '[{"id":1},{"id":2}]', "complete lines parsed")
}

const startMcpSession = (args, env) => {
  const child = spawn(process.execPath, [CLI_MAIN, "mcp", ...args], {
    env: { ...process.env, OPENROUTER_API_KEY: "", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  })
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  let out = ""
  let err = ""
  child.stdout.on("data", (chunk) => {
    out += chunk
  })
  child.stderr.on("data", (chunk) => {
    err += chunk
  })
  const exitPromise = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  const lines = () => completeJsonLines(out)
  const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`)
  const rpc = async (id, method, params) => {
    send({ jsonrpc: "2.0", id, method, params })
    return await waitForCondition(() => lines().find((entry) => entry.id === id), `JSON-RPC response ${id}`)
  }
  const init = async () => {
    await rpc(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "verify-mcp", version: "1" },
    })
    send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })
  }
  const close = async () => {
    child.stdin.end()
    const result = await exitPromise
    const trailing = out.slice(out.lastIndexOf("\n") + 1).trim()
    if (trailing !== "") {
      throw new Error(`Unexpected trailing non-newline-terminated stdout: ${trailing}`)
    }
    return result
  }
  return { send, rpc, init, close, lines, err: () => err }
}

const checkMcpStartupAndHandshake = async (root, fixture, env, captured) => {
  assertCliFailure(
    ["mcp", "--workspace", path.join(root, "missing")],
    env,
    "spindle: Cannot resolve workspace",
    "missing workspace",
  )
  assertCliFailure(
    ["mcp", "--workspace", fixture.workDir],
    { SPINDLE_CONFIG: path.join(root, "missing.toml") },
    "spindle: Could not read the Spindle configuration",
    "missing SPINDLE_CONFIG",
  )
  const badToml = writeMcpFile(root, "bad-op.toml", "[tools.bad")
  assertCliFailure(
    ["mcp", "--workspace", fixture.workDir],
    { SPINDLE_CONFIG: badToml },
    "spindle: Malformed TOML in",
    "malformed config.toml",
  )

  const uninit = startMcpSession(["--workspace", fixture.workDir], env)
  captured.push(
    assertRpcError(
      await uninit.rpc(10, "tools/list", {}),
      -32_600,
      "MCP error -32600: Initialize the MCP session before using tools.",
      "uninit list",
    ),
  )
  assertRpcError(
    await uninit.rpc(11, "tools/call", { name: "ask_reply", arguments: { message: "hi" } }),
    -32_600,
    "MCP error -32600: Initialize the MCP session before using tools.",
    "uninit call",
  )
  await uninit.rpc(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "probe", version: "1" },
  })
  assertRpcError(
    await uninit.rpc(12, "tools/list", {}),
    -32_600,
    "MCP error -32600: Initialize the MCP session before using tools.",
    "pre-initialized list",
  )
  assertEq((await uninit.close()).code, 0, "uninit server EOF")
}

const checkMcpBadInput = async (fixture, env, captured) => {
  const mcp = startMcpSession(["--workspace", fixture.workDir], env)
  await mcp.init()
  captured.push(
    assertRpcError(
      await mcp.rpc(20, "tools/call", { name: "missing", arguments: {} }),
      -32_602,
      "MCP error -32602: Unknown tool. List tools to see registered names.",
      "unknown tool",
    ),
    assertRpcError(
      await mcp.rpc(21, "tools/call", { name: "ask_reply", arguments: [] }),
      -32_603,
      '"expected": "record"',
      "non-object arguments",
      false,
    ),
  )

  const cases = [
    [
      22,
      "ask_reply",
      { message: "hi", workspace: "private-caller-val" },
      "invalid_input: Expected only a nonblank message string.",
      true,
    ],
    [23, "ask_reply", { message: "   " }, "invalid_input: Expected only a nonblank message string.", false],
    [24, "ask_reply", {}, "invalid_input: Expected only a nonblank message string.", false],
    [25, "lookup", { workspace: "task", limit: "bad-secret" }, 'invalid_input: Invalid input field "limit"', true],
    [
      26,
      "lookup",
      { workspace: "task", limit: 1, extra: "bad-secret" },
      "invalid_input: Invalid structured input",
      true,
    ],
    [
      27,
      "lookup",
      { workspace: "task", limit: 9_007_199_254_740_992 },
      "invalid_input: Expected a JSON object up to 1 MiB with safe integers.",
      true,
    ],
    [
      28,
      "lookup",
      { workspace: "x".repeat(1024 * 1024), limit: 1 },
      "invalid_input: Expected a JSON object up to 1 MiB with safe integers.",
      false,
    ],
  ]
  await recordToolErrors(mcp, cases, captured, "bad input")
  assertEq(existsSync(fixture.reqFile), false, "bad input requests skipped")
  assertEq(mcp.err(), "", "bad input stderr")
  assertEq((await mcp.close()).code, 0, "bad input EOF")
}

const checkMcpDiscovery = async (root, fixture, env, captured) => {
  const mcp = startMcpSession(["--workspace", fixture.workDir], env)
  await mcp.init()

  writeMcpFile(root, "proj/agents/prompts/lookup_prompt.ts", lookupPromptSource(false))
  captured.push(
    assertRpcError(
      await mcp.rpc(30, "tools/list", {}),
      -32_603,
      "MCP error -32603: Cannot publish tool. Run spindle tools describe lookup for details.",
      "dropped input list",
    ),
    assertDescribeFailure(
      "lookup",
      env,
      "The side A requiredSchema does not support the registered input",
      "describe dropped input",
    ),
    assertToolError(
      await mcp.rpc(33, "tools/call", { name: "lookup", arguments: { workspace: "a", limit: 1 } }),
      "invalid_config: Tool lookup: The side A requiredSchema does not support the registered input",
      "drifted schema",
    ),
  )
  writeMcpFile(root, "proj/agents/prompts/lookup_prompt.ts", lookupPromptSource(true))

  const badMod = writeMcpFile(root, "proj/agents/tools/bad_mod.ts", 'throw new Error("secret load boom")')
  captured.push(
    assertToolError(
      await mcp.rpc(9, "tools/call", { name: "ask_reply", arguments: { message: "hi" } }),
      "invalid_config: Cannot load the registered agent or its settings.",
      "broken module call",
    ),
  )
  assertDescribeFailure("ask_reply", env, "Cannot load the registered project", "describe broken module")
  const validateBroken = runCliRaw(["validate", fixture.projDir], env)
  assertEq(validateBroken.status, 1, "validate broken module exit")
  assertContainsAll(
    validateBroken.stdout,
    ["definition_load_failed error agents/tools/bad_mod.ts"],
    "validate broken module stdout",
  )
  rmSync(badMod, { force: true })
  assertEq((await mcp.close()).code, 0, "discovery EOF")

  const slowAgent = writeMcpFile(
    root,
    "proj/agents/agents/slow_load.ts",
    'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000)\nexport default { name: "slow_load", sideA: { prompt: "ask_prompt" }, sideB: { human: true } }',
  )
  const slowMcp = startMcpSession(["--workspace", fixture.workDir, "--timeout", "0.5"], env)
  await slowMcp.init()
  captured.push(
    assertRpcError(
      await slowMcp.rpc(35, "tools/list", {}),
      -32_603,
      "MCP error -32603: Tool discovery timed out.",
      "list timeout",
    ),
  )
  rmSync(slowAgent, { force: true })
  await slowMcp.close()
}

const checkMcpWorkspaceConfig = async (root, fixture, env, captured) => {
  const mcp = startMcpSession(["--workspace", fixture.workDir], env)
  await mcp.init()
  writeMcpFile(root, "work/agents.toml", '[agents."example.expert"]\nformt = "secret-val"\n')
  captured.push(
    assertToolError(
      await mcp.rpc(31, "tools/call", { name: "ask_reply", arguments: { message: "hi" } }),
      'invalid_config: Tool ask_reply: Unknown setting agents."example.expert"."formt"',
      "bad agents.toml key",
    ),
  )
  writeMcpFile(root, "work/agents.toml", '[agents."example.expert"]\nformat = "brief"\n')

  const movedDir = path.join(root, "work_old")
  renameSync(fixture.workDir, movedDir)
  writeMcpFile(root, "work/agents.toml", '[agents."example.expert"]\nformat = "brief"\n')
  assertToolError(
    await mcp.rpc(32, "tools/call", { name: "ask_reply", arguments: { message: "hi" } }),
    "invalid_config: Tool ask_reply: The workspace directory changed at ",
    "replaced workspace",
    false,
  )
  rmSync(fixture.workDir, { recursive: true, force: true })
  renameSync(movedDir, fixture.workDir)
  assertEq((await mcp.close()).code, 0, "workspace config EOF")
}

const checkMcpProviderAndStops = async (fixture, env, captured) => {
  const routes = runCliRaw(["validate", fixture.projDir, "--list", "--routes"], env)
  assertEq(routes.status, 0, "validate --routes exit")
  assertContainsAll(routes.stdout, ["or_model", "openrouter", "missing"], "validate --routes output")

  const mcp = startMcpSession(["--workspace", fixture.workDir], env)
  await mcp.init()
  const cases = [
    [40, "ask_reply", { message: "provider_error" }, "failed: The invocation failed.", true],
    [41, "ask_or", { message: "hi" }, "failed: The invocation failed.", false],
    [50, "ask_session", { message: "hello" }, "no_result: The agent stopped without the requested result.", true],
    [
      51,
      "ask_reply",
      { message: "finish_session" },
      "no_result: The agent stopped without the requested result.",
      false,
    ],
    [6, "ask_hook_child", { message: "hello" }, "needs_input: The agent needs human input.", true],
  ]
  await recordToolErrors(mcp, cases, captured, "provider/stop")
  assertEq(mcp.err(), "", "provider/stop stderr")
  assertEq((await mcp.close()).code, 0, "provider/stop EOF")

  const scriptFile = writeMcpFile(
    path.dirname(fixture.opConfig),
    "sample-script.json",
    JSON.stringify({ responses: [{ text: "scripted" }] }),
  )
  assertCliFailure(
    ["run", "ask_reply", "--dir", fixture.projDir, "--script", scriptFile, "-m", "hi"],
    env,
    "spindle: Arguments for prompt ask_prompt do not match its requiredSchema",
    "spindle run requiredSchema",
  )
}

const runBlockedInvokeCancel = async (fixture, env, captured) => {
  rmSync(fixture.blockedPidFile, { force: true })
  const inv = spawn(
    process.execPath,
    [CLI_MAIN, "invoke", "ask_reply", "--workspace", fixture.workDir, "-m", "block", "--json", "--timeout", "15"],
    {
      env: { ...process.env, OPENROUTER_API_KEY: "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  let invOut = ""
  inv.stdout.on("data", (chunk) => {
    invOut += chunk.toString("utf8")
  })
  await waitForCondition(() => existsSync(fixture.blockedPidFile), "invoke blocked worker pid")
  const invPid = Number(readFileSync(fixture.blockedPidFile, "utf8"))
  inv.kill("SIGTERM")
  const invCode = await new Promise((resolve) => {
    inv.once("close", resolve)
  })
  assertEq(invCode, 1, "invoke SIGTERM exit")
  assertEq(
    invOut.trim(),
    '{"ok":false,"code":"cancelled","message":"The invocation was cancelled."}',
    "invoke SIGTERM json",
  )
  assertEq(pidAlive(invPid), false, "invoke SIGTERM worker reaped")
  captured.push(invOut.trim())
}

const checkMcpTimeoutAndCancel = async (fixture, env, captured) => {
  rmSync(fixture.blockedPidFile, { force: true })
  const timeoutMcp = startMcpSession(["--workspace", fixture.workDir, "--timeout", "1.5"], env)
  await timeoutMcp.init()
  captured.push(
    assertToolError(
      await timeoutMcp.rpc(60, "tools/call", { name: "ask_reply", arguments: { message: "block" } }),
      "timeout: The invocation exceeded its deadline.",
      "timeout",
    ),
  )
  if (existsSync(fixture.blockedPidFile)) {
    assertEq(pidAlive(Number(readFileSync(fixture.blockedPidFile, "utf8"))), false, "timed out worker reaped")
  }
  assertEq((await timeoutMcp.close()).code, 0, "timeout EOF")

  rmSync(fixture.blockedPidFile, { force: true })
  const mcp = startMcpSession(["--workspace", fixture.workDir, "--timeout", "30"], env)
  await mcp.init()
  mcp.send({
    jsonrpc: "2.0",
    id: 70,
    method: "tools/call",
    params: { name: "ask_reply", arguments: { message: "block" } },
  })
  await waitForCondition(() => existsSync(fixture.blockedPidFile), "blocked worker pid")
  const blockedPid = Number(readFileSync(fixture.blockedPidFile, "utf8"))
  const fast = await mcp.rpc(71, "tools/call", { name: "ask_reply", arguments: { message: "fast" } })
  assertEq(fast.result?.content?.[0]?.text, "brief:fast", "parallel fast call")
  captured.push(JSON.stringify(fast))
  mcp.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 70 } })
  await waitForCondition(() => !pidAlive(blockedPid), "cancelled worker death")
  const ping = await mcp.rpc(72, "ping", {})
  assertEq(JSON.stringify(ping.result), "{}", "ping after cancel")
  captured.push(JSON.stringify(ping))
  if (mcp.lines().some((row) => row.id === 70)) {
    throw new Error("Cancelled request id 70 unexpectedly produced a response")
  }
  assertEq((await mcp.close()).code, 0, "cancel EOF")
  await runBlockedInvokeCancel(fixture, env, captured)
}

const extractCompactJsonDoc = (doc) => {
  const normalized = [doc]
  for (const match of doc.matchAll(/```json\r?\n(?<body>[\s\S]*?)```/gu)) {
    const body = match.groups?.body?.trim() ?? ""
    try {
      normalized.push(JSON.stringify(JSON.parse(body)))
    } catch {
      for (const line of body.split(/\r?\n/u)) {
        const trimmed = line.trim()
        if (trimmed) {
          normalized.push(JSON.stringify(JSON.parse(trimmed)))
        }
      }
    }
  }
  return normalized.join("\n")
}

const main = async () => {
  if (!existsSync(CLI_MAIN)) {
    console.error(`FAIL: Missing compiled CLI at ${CLI_MAIN}. Run pnpm build in the repository root first.`)
    process.exitCode = 1
    return
  }
  checkSplitLineFraming()
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "spindle-web-mcp-"))
  try {
    const fixture = setupMcpFixture(tempRoot)
    const env = { SPINDLE_CONFIG: fixture.opConfig }
    const captured = []
    await checkMcpStartupAndHandshake(tempRoot, fixture, env, captured)
    await checkMcpBadInput(fixture, env, captured)
    await checkMcpDiscovery(tempRoot, fixture, env, captured)
    await checkMcpWorkspaceConfig(tempRoot, fixture, env, captured)
    await checkMcpProviderAndStops(fixture, env, captured)
    await checkMcpTimeoutAndCancel(fixture, env, captured)
    const doc = extractCompactJsonDoc(readFileSync(TROUBLESHOOTING_DOC, "utf8"))
    assertContainsAll(doc, captured, TROUBLESHOOTING_DOC)
    console.log(
      `verify-mcp-troubleshooting: OK (${captured.length} live protocol/CLI responses matched in troubleshooting.mdx)`,
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

await main()
