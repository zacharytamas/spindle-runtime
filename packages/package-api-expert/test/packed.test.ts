import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { expect, test } from "vitest"

const run = promisify(execFile)
const root = path.resolve(import.meta.dirname, "..")
const cli = path.resolve(root, "../runtime/src/cli/main.ts")
const name = "standardagent-package-api-expert"

// Install the archive with only its declared production dependencies, using the locked copies offline.
const install = async (host: string) => {
  const pkg = path.join(host, "node_modules", name)
  mkdirSync(pkg, { recursive: true })
  const { stdout } = await run("npm", ["pack", "--offline", "--silent", "--pack-destination", host], { cwd: root })
  await run("tar", ["-xzf", path.join(host, stdout.trim()), "--strip-components=1", "-C", pkg])
  const manifest = JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8"))
  expect(Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }).toSorted()).toStrictEqual([
    "@standardagents/spec",
    "typescript",
    "zod",
  ])
  for (const dependency of Object.keys(manifest.dependencies)) {
    const destination = path.join(pkg, "node_modules", dependency)
    mkdirSync(path.dirname(destination), { recursive: true })
    symlinkSync(path.join(root, "node_modules", dependency), destination, "dir")
  }
}

const event = (type: string, data = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const answer = (attempt: number) => {
  const snippet = `import {twice} from "math"\nexport const n = twice(${attempt === 1 ? "false" : "21"})`
  const input = { summary: "Use twice.", explanation: "It takes a number.", snippet }
  return [
    event("message_start", { message: { usage: { input_tokens: 1 } } }),
    event("content_block_start", {
      index: 0,
      content_block: { type: "tool_use", id: `call_${attempt}`, name: "answer_api_question", input: {} },
    }),
    event("content_block_delta", {
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
    }),
    event("content_block_stop", { index: 0 }),
    event("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }),
    event("message_stop"),
  ].join("")
}

test("discovers the installed package and repairs an invalid example through the routed provider", async () => {
  const host = mkdtempSync(path.join(tmpdir(), "expert-install-"))
  const requests: string[] = []
  const server = createServer((request, response) => {
    let body = ""
    request.setEncoding("utf8")
    request.on("data", (chunk) => {
      body += chunk
    })
    request.on("end", () => {
      requests.push(body)
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.end(answer(requests.length))
    })
  })
  try {
    await install(host)
    mkdirSync(path.join(host, "agents"))
    const math = path.join(host, "node_modules", "math")
    mkdirSync(math)
    writeFileSync(
      path.join(math, "package.json"),
      JSON.stringify({ name: "math", version: "1.0.0", types: "index.d.ts" }),
    )
    writeFileSync(path.join(math, "index.d.ts"), "export declare function twice(n:number):number")
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (!address || typeof address === "string") {
      throw new Error("No loopback port")
    }
    const config = path.join(host, "config.toml")
    writeFileSync(
      config,
      `[tools.ask_package]
project = ${JSON.stringify(host)}
agent = "${name}/package_api_expert"
config_id = "package_api_expert"
input = "structured"

[providers.script]
type = "anthropic"
base_url = "http://127.0.0.1:${address.port}"
api_key_env = "SCRIPT_KEY"

[[routes]]
provider = "anthropic"
model = "claude-haiku-4-5"
via = "script"
`,
    )
    const command = async (...args: string[]) => {
      const { stdout } = await run(process.execPath, ["--conditions=spindle-source", cli, ...args, "--json"], {
        cwd: host,
        env: { PATH: process.env.PATH, SPINDLE_CONFIG: config, SCRIPT_KEY: "offline" },
        timeout: 25_000,
      })
      return JSON.parse(stdout)
    }
    const description = await command("tools", "describe", "ask_package")
    expect(Object.keys(description.inputSchema.properties).toSorted()).toStrictEqual([
      "include_examples",
      "package",
      "question",
    ])
    expect(requests).toHaveLength(0)
    const result = await command(
      "invoke",
      "ask_package",
      "--input",
      JSON.stringify({ package: "math", question: "Double a number?" }),
    )
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain("TS2345")
    expect(result.ok).toBe(true)
    expect(result.text).toContain("twice(21)")
    expect(result.text).toContain("index.d.ts:1")
  } finally {
    server.close()
    rmSync(host, { recursive: true, force: true })
  }
}, 60_000)
