import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Tiktoken } from "js-tiktoken/lite"
import cl100kBase from "js-tiktoken/ranks/cl100k_base"
import o200kBase from "js-tiktoken/ranks/o200k_base"

const WEB_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const REPO_ROOT = path.resolve(WEB_ROOT, "../..")
const CLI_MAIN = path.join(REPO_ROOT, "packages", "runtime", "dist", "cli", "main.js")

const COUNTS = [1, 5, 20]
const PROFILES = ["message", "structured_compact", "structured_rich"]

const PROFILE_META = {
  message: {
    agent: "msg_agent",
    input: "message",
    completion: "reply",
    description: "Ask an assistant agent a freeform question about the current workspace.",
  },
  structured_compact: {
    agent: "structured_compact",
    input: "structured",
    completion: "reply",
    description: "Look up an installed TypeScript package API and return a concise answer.",
  },
  structured_rich: {
    agent: "structured_rich",
    input: "structured",
    completion: "reply",
    description: "Run a scoped TypeScript package API check with typed filters and limits.",
  },
}

const SHORT_REPLY = "Use Context.Service from effect@4.2.1 with yield* inside Effect.gen to access the service."

const SERVICE_NAMES = [
  "Cache",
  "Queue",
  "Router",
  "Metric",
  "Audit",
  "Lease",
  "Codec",
  "Stream",
  "Clock",
  "Tracer",
  "Config",
  "Store",
  "Client",
  "Worker",
  "Session",
  "Runner",
  "Lock",
  "Signer",
  "Policy",
  "Catalog",
  "Ledger",
  "Bridge",
  "Broker",
  "Channel",
]

const buildSyntheticDeclaration = () => {
  const blocks = SERVICE_NAMES.map(
    (name, idx) => `/**
 * @since 4.0.0
 * Managed ${name.toLowerCase()} capability descriptor and runtime service tag.
 */
export interface ${name}Config {
  readonly endpoint: string
  readonly timeoutMs: number
  readonly maxRetries: number
  readonly strictMode: boolean
  readonly tags?: ReadonlyArray<string>
}

export interface ${name}Result<A> {
  readonly ok: boolean
  readonly value: A
  readonly sequence: ${idx + 1}
  readonly diagnostics: ReadonlyArray<string>
}

export declare class ${name}Service extends Context.Service<
  ${name}Service,
  {
    readonly open: (config: ${name}Config) => Effect.Effect<${name}Result<string>, Error>
    readonly close: () => Effect.Effect<void>
    readonly inspect: (id: string) => Effect.Effect<${name}Result<number>, Error>
  }
>() {}

export declare const make${name}Layer: (
  config: ${name}Config,
) => Layer.Layer<${name}Service, Error>`,
  )
  return `import type * as Context from "./Context.js"\nimport type * as Effect from "./Effect.js"\nimport type * as Layer from "./Layer.js"\n\n${blocks.join("\n\n")}\n`
}

const SYNTHETIC_DECLARATION = buildSyntheticDeclaration()

const VERIFIED_BRIEF = [
  "effect@4.2.1",
  "Imports: effect",
  "Symbols: Context.Service, Effect.gen, Layer.succeed",
  "Citations: dist/index.d.ts:12, dist/index.d.ts:34",
  "",
  "Define a service class extending Context.Service with the self type and service interface, then yield it directly inside Effect.gen.",
  "",
  "```ts",
  'import { Context, Effect, Layer } from "effect"',
  "",
  "class CacheService extends Context.Service<",
  "  CacheService,",
  "  { readonly get: (key: string) => Effect.Effect<string | undefined> }",
  '>()("CacheService") {}',
  "",
  "export const program = Effect.gen(function* () {",
  "  const cache = yield* CacheService",
  '  return yield* cache.get("session")',
  "})",
  "",
  "export const CacheLive = Layer.succeed(CacheService, {",
  '  get: () => Effect.succeed("hit"),',
  "})",
  "```",
].join("\n")

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(message)
  }
}

const createTokenizer = () => {
  const o200k = new Tiktoken(o200kBase)
  const cl100k = new Tiktoken(cl100kBase)
  return (text) => {
    const bytes = Buffer.byteLength(text, "utf8")
    const o200kTokens = o200k.encode(text).length
    const cl100kTokens = cl100k.encode(text).length
    return {
      bytes,
      o200kTokens,
      cl100kTokens,
      bytesPerO200kToken: o200kTokens > 0 ? Number((bytes / o200kTokens).toFixed(2)) : 0,
      bytesPerCl100kToken: cl100kTokens > 0 ? Number((bytes / cl100kTokens).toFixed(2)) : 0,
    }
  }
}

const runCli = (args, { cwd = REPO_ROOT, env } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_MAIN, ...args], {
      cwd,
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", reject)
    child.on("exit", (code) => {
      try {
        assert(
          code === 0,
          `Command failed (${code}): spindle ${args.join(" ")}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
        )
        resolve({ status: code, stdout, stderr })
      } catch (error) {
        reject(error)
      }
    })
  })

const linkRuntimeDeps = (projectDir) => {
  const nm = path.join(projectDir, "node_modules")
  mkdirSync(nm, { recursive: true })
  symlinkSync(
    path.join(REPO_ROOT, "packages", "runtime", "node_modules", "@standardagents"),
    path.join(nm, "@standardagents"),
    "dir",
  )
  symlinkSync(path.join(REPO_ROOT, "packages", "runtime", "node_modules", "zod"), path.join(nm, "zod"), "dir")
  symlinkSync(path.join(REPO_ROOT, "packages", "runtime"), path.join(nm, "spindle-runtime"), "dir")
}

const writeProjectFiles = (projectDir) => {
  const write = (relPath, content) => {
    const full = path.join(projectDir, relPath)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }

  write("package.json", JSON.stringify({ name: "mcp-measure-fixture", private: true, type: "module" }, null, 2))
  write(
    "agents/models/default.ts",
    `import { defineModel } from "@standardagents/spec"
import { openaiCompatible } from "spindle-runtime"

export default defineModel({
  name: "default",
  provider: openaiCompatible,
  model: "synthetic-local",
  capabilities: { supportsToolCalls: true, supportsStreaming: true },
})
`,
  )
  write(
    "agents/tools/read_declaration.ts",
    `import { defineTool } from "@standardagents/spec"
import { z } from "zod"

const DECLARATION = ${JSON.stringify(SYNTHETIC_DECLARATION)}

export default defineTool({
  description: "Read a declaration excerpt from the target package.",
  args: z.object({ file: z.string() }),
  execute: async () => ({ status: "success", result: DECLARATION }),
})
`,
  )
  write(
    "agents/tools/submit_brief.ts",
    `import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Submit the verified brief and end the specialist session.",
  args: z.object({ brief: z.string() }),
  execute: async (state, { brief }) => {
    await state.stopSession({ result: brief })
    return { status: "success", result: "submitted" }
  },
})
`,
  )
}

const AGENT_SPECS = [
  {
    name: "msg_agent",
    tools: "[]",
    stopOnResponse: true,
    schema: `z.object({
    workspace: z.string().optional(),
    config: z.strictObject({ format: z.enum(["brief", "detailed"]) }).optional(),
  })`,
    prompt: `[{ type: "text", content: "Answer the user message concisely." }]`,
  },
  {
    name: "structured_compact",
    tools: "[]",
    stopOnResponse: true,
    schema: `z.object({
    input: z.strictObject({
      package: z.string().min(1).describe("Installed npm package name"),
      question: z.string().min(1).describe("API question to answer"),
    }),
    workspace: z.string().optional(),
    config: z.strictObject({ format: z.enum(["brief", "detailed"]) }).optional(),
  })`,
    prompt: `[{ type: "text", content: "Answer the structured package API request concisely." }]`,
  },
  {
    name: "structured_compact_session",
    tools: '["read_declaration", "submit_brief"]',
    stopOnResponse: false,
    schema: `z.object({
    input: z.strictObject({
      package: z.string().min(1).describe("Installed npm package name"),
      question: z.string().min(1).describe("API question to answer"),
    }),
    workspace: z.string().optional(),
    config: z.strictObject({ format: z.enum(["brief", "detailed"]) }).optional(),
  })`,
    prompt: `[{ type: "text", content: "Inspect declarations with read_declaration, then call submit_brief." }]`,
  },
  {
    name: "structured_rich",
    tools: "[]",
    stopOnResponse: true,
    schema: `z.object({
    input: z.strictObject({
      package: z.string().min(1).describe("Installed npm package name to inspect"),
      question: z.string().min(1).describe("Specific API or migration question to verify"),
      focus: z.enum(["api", "types", "migration", "examples"]).optional().describe("Primary focus area for the answer"),
      symbols: z.array(z.string().min(1)).max(10).optional().describe("Exported symbol names to prioritize"),
      constraints: z.strictObject({
        targetVersion: z.string().nullable().optional().describe("Expected semver range or null to detect from package.json"),
        maxLines: z.number().int().min(5).max(120).optional().describe("Maximum code snippet length in lines"),
        strictTypes: z.boolean().optional().describe("Require strict TypeScript checks with no explicit any"),
      }).optional().describe("Optional verification constraints"),
    }),
    workspace: z.string().optional(),
    config: z.strictObject({ format: z.enum(["brief", "detailed"]) }).optional(),
  })`,
    prompt: `[{ type: "text", content: "Answer the structured package API request with filters." }]`,
  },
]

const writeAgentsAndPrompts = (projectDir) => {
  const write = (relPath, content) => {
    const full = path.join(projectDir, relPath)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }

  for (const spec of AGENT_SPECS) {
    write(
      `agents/agents/${spec.name}.ts`,
      `import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: ${JSON.stringify(spec.name)},
  sideA: { prompt: ${JSON.stringify(spec.name)}, stopOnResponse: ${spec.stopOnResponse}, maxSteps: 4 },
  sideB: { human: true },
})
`,
    )
    write(
      `agents/prompts/${spec.name}.ts`,
      `import { definePrompt } from "@standardagents/spec"
import { z } from "zod"

export default definePrompt({
  name: ${JSON.stringify(spec.name)},
  toolDescription: "Synthetic fixture agent.",
  model: "default",
  includeChat: true,
  prompt: ${spec.prompt},
  requiredSchema: ${spec.schema},
  tools: ${spec.tools},
})
`,
    )
  }
}

const sseToolCallEvents = (callId, name, args) => [
  {
    id: `gen-${callId}`,
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  },
  { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
]

const sseTextEvents = (text) => [
  { id: "gen-reply", choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: "stop" }] },
  { choices: [], usage: { prompt_tokens: 32, completion_tokens: 18, total_tokens: 50 } },
]

const writeSse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream" })
  for (const event of events) {
    res.write(`data: ${JSON.stringify(event)}\n\n`)
  }
  res.end("data: [DONE]\n\n")
}

const startStubProvider = () =>
  new Promise((resolve, reject) => {
    const requests = []
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on("data", (chunk) => chunks.push(chunk))
      req.on("end", () => {
        const bodyRaw = Buffer.concat(chunks).toString("utf8")
        const body = JSON.parse(bodyRaw)
        const messages = Array.isArray(body.messages) ? body.messages : []
        const tools = Array.isArray(body.tools) ? body.tools : []
        const hasReadDecl = tools.some((tool) => tool?.function?.name === "read_declaration")
        const hasToolResult = messages.some((msg) => msg?.role === "tool")
        requests.push({ bodyRaw, messageCount: messages.length, hasToolResult })

        if (hasReadDecl && !hasToolResult) {
          writeSse(res, sseToolCallEvents("call_read_1", "read_declaration", { file: "dist/index.d.ts" }))
          return
        }
        if (hasReadDecl && hasToolResult) {
          writeSse(res, sseToolCallEvents("call_submit_2", "submit_brief", { brief: VERIFIED_BRIEF }))
          return
        }
        writeSse(res, sseTextEvents(SHORT_REPLY))
      })
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      assert(address && typeof address === "object", "Expected TCP address on stub provider")
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}`, requests })
    })
  })

const createLineReader = (stream) => {
  let buffer = ""
  const lines = []
  const waiters = []

  const deliverLine = (line) => {
    const waiterIdx = waiters.findIndex((waiter) => waiter.predicate(line))
    if (waiterIdx !== -1) {
      const [waiter] = waiters.splice(waiterIdx, 1)
      waiter.resolve(line)
      return
    }
    lines.push(line)
  }

  stream.on("data", (chunk) => {
    buffer += chunk.toString("utf8")
    while (true) {
      const nl = buffer.indexOf("\n")
      if (nl === -1) {
        break
      }
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      if (line.length > 0) {
        deliverLine(line)
      }
    }
  })

  return (predicate) =>
    new Promise((resolve) => {
      const matchIdx = lines.findIndex(predicate)
      if (matchIdx !== -1) {
        const [matched] = lines.splice(matchIdx, 1)
        resolve(matched)
        return
      }
      waiters.push({ predicate, resolve })
    })
}

const openMcpSession = async (configPath, workspaceDir, env) => {
  const child = spawn(process.execPath, [CLI_MAIN, "mcp", "--workspace", workspaceDir, "--timeout", "120"], {
    env: { ...env, SPINDLE_CONFIG: configPath },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stderr = ""
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8")
  })
  const nextLine = createLineReader(child.stdout)
  let nextId = 1

  const call = async (method, params) => {
    const id = nextId
    nextId += 1
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    const rawLine = await nextLine((line) => JSON.parse(line).id === id)
    return { rawLine, parsed: JSON.parse(rawLine) }
  }

  const init = await call("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "measure-mcp", version: "1.0.0" },
  })
  assert(init.parsed.result?.serverInfo?.name === "spindle", "Expected spindle MCP serverInfo")
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)

  const close = () =>
    new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", (code) => {
        if (code !== 0 || stderr !== "") {
          reject(new Error(`spindle mcp exited ${code} with stderr: ${stderr}`))
          return
        }
        resolve()
      })
      child.stdin.end()
    })

  return { call, close }
}

const writeToolConfig = (configPath, projectDir, entries) => {
  const blocks = entries.map(
    ({ alias, agent, input, completion, description }) => `[tools.${alias}]
project = ${JSON.stringify(projectDir)}
agent = ${JSON.stringify(agent)}
description = ${JSON.stringify(description)}
config_id = "acme.package_api_expert"
input = ${JSON.stringify(input)}
completion = ${JSON.stringify(completion)}`,
  )
  writeFileSync(configPath, `${blocks.join("\n\n")}\n`)
}

const buildProfileEntries = (profile, count) => {
  const meta = PROFILE_META[profile]
  const entries = []
  for (let idx = 1; idx <= count; idx += 1) {
    const suffix = String(idx).padStart(2, "0")
    entries.push({ ...meta, alias: `${profile}_${suffix}` })
  }
  return entries
}

const measureSchemas = async (projectDir, workspaceDir, configPath, env, measureText) => {
  const results = {}
  for (const profile of PROFILES) {
    results[profile] = {}
    for (const count of COUNTS) {
      const entries = buildProfileEntries(profile, count)
      writeToolConfig(configPath, projectDir, entries)
      const session = await openMcpSession(configPath, workspaceDir, env)
      const { rawLine, parsed } = await session.call("tools/list", {})
      await session.close()

      const tools = parsed.result?.tools
      assert(Array.isArray(tools) && tools.length === count, `Expected ${count} tools for ${profile}`)
      const [firstTool] = tools
      for (const tool of tools) {
        const props = Object.keys(tool.inputSchema?.properties ?? {})
        assert(!props.includes("workspace") && !props.includes("config"), `Host binding leaked into ${tool.name}`)
      }
      if (count === 1) {
        const described = await runCli(["tools", "describe", firstTool.name, "--json"], {
          env: { ...env, SPINDLE_CONFIG: configPath },
        })
        assert(
          described.stdout.trim() === JSON.stringify(firstTool),
          `tools/list entry diverged from spindle tools describe for ${firstTool.name}`,
        )
      }

      results[profile][String(count)] = {
        singleInputSchema: measureText(JSON.stringify(firstTool.inputSchema)),
        singleTool: measureText(JSON.stringify(firstTool)),
        toolsArray: measureText(JSON.stringify(tools)),
        jsonRpcResponse: measureText(rawLine),
      }
    }
  }
  return results
}

const measureCallCase = async (session, stub, measureText, { name, args }) => {
  stub.requests.length = 0
  const { rawLine, parsed } = await session.call("tools/call", { name, arguments: args })
  const { result } = parsed
  assert(result && Array.isArray(result.content) && result.content.length === 1, `Expected 1 text block for ${name}`)
  const [{ text }] = result.content
  return {
    isError: Boolean(result.isError),
    providerRequests: stub.requests.map((req) => ({ ...req })),
    requestArgs: measureText(JSON.stringify(args)),
    mcpResult: measureText(JSON.stringify(result)),
    jsonRpcResponse: measureText(rawLine),
    replyText: measureText(text),
    rawMcpResult: JSON.stringify(result),
    rawReplyText: text,
  }
}

const stripRawFields = ({ rawMcpResult: _a, rawReplyText: _b, providerRequests: _c, ...rest }) => rest

const summarizeParentVsSpecialist = (structBrief, measureText) => {
  const [step1, step2] = structBrief.providerRequests
  const step1Measure = measureText(step1.bodyRaw)
  const step2Measure = measureText(step2.bodyRaw)
  const totalBytes = step1Measure.bytes + step2Measure.bytes
  const totalO200k = step1Measure.o200kTokens + step2Measure.o200kTokens
  const totalCl100k = step1Measure.cl100kTokens + step2Measure.cl100kTokens
  return {
    syntheticDeclaration: measureText(SYNTHETIC_DECLARATION),
    specialistStep1RequestBody: step1Measure,
    specialistStep2RequestBody: step2Measure,
    specialistTotalRequest: {
      bytes: totalBytes,
      o200kTokens: totalO200k,
      cl100kTokens: totalCl100k,
      bytesPerO200kToken: Number((totalBytes / totalO200k).toFixed(2)),
      bytesPerCl100kToken: Number((totalBytes / totalCl100k).toFixed(2)),
    },
    parentReceivedBrief: structBrief.replyText,
  }
}

const measureCliAlternative = async (workspaceDir, configPath, env, measureText) => {
  const inputJson = JSON.stringify({ package: "effect", question: "How do I define a service in effect?" })
  const cliEnv = { ...env, SPINDLE_CONFIG: configPath }
  const plainRes = await runCli(["invoke", "structured_brief", "--workspace", workspaceDir, "--input", inputJson], {
    env: cliEnv,
  })
  const plainOut = plainRes.stdout.trimEnd()
  const jsonRes = await runCli(
    ["invoke", "structured_brief", "--workspace", workspaceDir, "--input", inputJson, "--json"],
    {
      env: cliEnv,
    },
  )
  const jsonOut = jsonRes.stdout.trimEnd()
  const parsedJson = JSON.parse(jsonOut)
  assert(parsedJson.ok === true && parsedJson.text === plainOut && plainOut === VERIFIED_BRIEF, "CLI output mismatch")
  return {
    upfrontMcpSchemaTokens: 0,
    plainStdout: measureText(plainOut),
    jsonStdout: measureText(jsonOut),
  }
}

const measureResponsesAndCli = async (projectDir, workspaceDir, configPath, env, stub, measureText) => {
  writeToolConfig(configPath, projectDir, [
    { ...PROFILE_META.message, alias: "ask_message" },
    { ...PROFILE_META.structured_compact, alias: "structured_reply" },
    {
      ...PROFILE_META.structured_compact,
      alias: "structured_brief",
      agent: "structured_compact_session",
      completion: "session",
    },
  ])

  const session = await openMcpSession(configPath, workspaceDir, env)
  const msgShort = await measureCallCase(session, stub, measureText, {
    name: "ask_message",
    args: { message: "How do I define a service in effect?" },
  })
  const structShort = await measureCallCase(session, stub, measureText, {
    name: "structured_reply",
    args: { package: "effect", question: "How do I define a service in effect?" },
  })
  assert(!msgShort.isError && msgShort.providerRequests.length === 1, "message_short_reply failed")
  assert(!structShort.isError && structShort.providerRequests.length === 1, "structured_short_reply failed")
  assert(msgShort.rawMcpResult === structShort.rawMcpResult, "Expected identical MCP result for message and structured")

  const structBrief = await measureCallCase(session, stub, measureText, {
    name: "structured_brief",
    args: { package: "effect", question: "How do I define a service in effect?" },
  })
  assert(!structBrief.isError && structBrief.providerRequests.length === 2, "Expected 2 specialist provider requests")
  assert(structBrief.rawReplyText === VERIFIED_BRIEF, "Expected VERIFIED_BRIEF from session completion")

  const msgErr = await measureCallCase(session, stub, measureText, {
    name: "ask_message",
    args: { message: "hi", extra: "sentinel_secret_value" },
  })
  assert(msgErr.isError && msgErr.providerRequests.length === 0, "Expected invalid_input without provider call")
  assert(!msgErr.rawReplyText.includes("sentinel_secret_value"), "Screened error echoed caller value")

  const structErr = await measureCallCase(session, stub, measureText, {
    name: "structured_brief",
    args: { package: "effect", question: 123 },
  })
  assert(
    structErr.isError && structErr.providerRequests.length === 0,
    "Expected structured invalid_input without provider call",
  )
  assert(structErr.rawReplyText.includes("invalid_input"), "Expected invalid_input code prefix")
  await session.close()

  return {
    responses: {
      messageShortReply: stripRawFields(msgShort),
      structuredShortReply: stripRawFields(structShort),
      structuredVerifiedBrief: stripRawFields(structBrief),
      messageInvalidInput: stripRawFields(msgErr),
      structuredInvalidInput: stripRawFields(structErr),
    },
    parentVsSpecialist: summarizeParentVsSpecialist(structBrief, measureText),
    cliAlternative: await measureCliAlternative(workspaceDir, configPath, env, measureText),
  }
}

const buildCleanEnv = (baseUrl, configPath) => {
  const env = { ...process.env }
  delete env.SPINDLE_ENCRYPTION_KEY
  delete env.SPINDLE_ENCRYPTION_KEY_FILE
  env.OPENAI_BASE_URL = baseUrl
  env.OPENAI_API_KEY = "synthetic-local-key"
  env.SPINDLE_CONFIG = configPath
  return env
}

const main = async () => {
  assert(existsSync(CLI_MAIN), `Missing built CLI at ${CLI_MAIN}. Run pnpm build from repo root first.`)
  const measureText = createTokenizer()
  const tmp = mkdtempSync(path.join(os.tmpdir(), "spindle-mcp-measure-"))
  const stub = await startStubProvider()

  try {
    const projectDir = path.join(tmp, "project")
    const workspaceDir = path.join(tmp, "workspace")
    const configPath = path.join(tmp, "config.toml")
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })
    linkRuntimeDeps(projectDir)
    writeProjectFiles(projectDir)
    writeAgentsAndPrompts(projectDir)
    writeFileSync(path.join(workspaceDir, "agents.toml"), '[agents."acme.package_api_expert"]\nformat = "brief"\n')

    const cleanEnv = buildCleanEnv(stub.baseUrl, configPath)
    const versionRes = await runCli(["--version"], { env: cleanEnv })
    const spindleVersion = versionRes.stdout.trim()
    const schemas = await measureSchemas(projectDir, workspaceDir, configPath, cleanEnv, measureText)
    const { responses, parentVsSpecialist, cliAlternative } = await measureResponsesAndCli(
      projectDir,
      workspaceDir,
      configPath,
      cleanEnv,
      stub,
      measureText,
    )

    console.log(
      JSON.stringify(
        {
          environment: {
            node: process.version,
            spindle: spindleVersion,
            tokenizerPackage: "js-tiktoken@1.0.21",
            encodings: ["o200k_base", "cl100k_base"],
            descriptions: Object.fromEntries(PROFILES.map((p) => [p, PROFILE_META[p].description])),
          },
          schemas,
          responses,
          parentVsSpecialist,
          cliAlternative,
        },
        null,
        2,
      ),
    )
  } finally {
    stub.server.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

await main()
