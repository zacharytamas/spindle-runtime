import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, onTestFinished } from "vitest"

const execFileAsync = promisify(execFile)
const packageRoot = path.resolve(import.meta.dirname, "..")
const cli = path.resolve(packageRoot, "../runtime/src/cli/main.ts")
const CONFIG_ID = "spindle.code_reviewer"

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim()

const temporary = (prefix: string) => realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))

// A repository whose first commit holds `committed`, with `changed` written on top and left uncommitted.
export const repository = (
  changed: Record<string, string>,
  committed: Record<string, string> = {},
  format: "sha1" | "sha256" = "sha1",
) => {
  const root = temporary("reviewer-repo-")
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  sh(root, "init", "-q", "-b", "main", `--object-format=${format}`)
  sh(root, "config", "user.email", "test@example.com")
  sh(root, "config", "user.name", "Test")
  write("src/average.js", "export const average = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length\n")
  for (const [file, text] of Object.entries(committed)) {
    write(file, text)
  }
  sh(root, "add", "-A")
  sh(root, "commit", "-qm", "init")
  for (const [file, text] of Object.entries(changed)) {
    write(file, text)
  }
  return { root, write, git: (...args: string[]) => sh(root, ...args) }
}

// A repository whose second commit writes `files` on top of the first.
export const committed = (files: Record<string, string>, message = "change") => {
  const repo = repository(files)
  repo.git("add", "-A")
  repo.git("commit", "-qm", message)
  return repo
}

export const agentsToml = (fields: Record<string, unknown>) =>
  `[agents."${CONFIG_ID}"]\n${Object.entries(fields)
    .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
    .join("\n")}\n`

// Every file under a directory with its content hash and modification time, to show that a review wrote nothing.
export const filesUnder = (root: string) => {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name)
      const entry = lstatSync(full)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const hash = createHash("sha256").update(readFileSync(full)).digest("hex")
        files.push(`${path.relative(root, full)} ${hash} ${statSync(full).mtimeMs}`)
      }
    }
  }
  walk(root)
  return files.toSorted()
}

// The tree real Git would record for a copy of the repository, so the copy's own index and objects absorb the writes.
// `add` names the pathspecs `git add -A` gets; staged changes are recorded as they stand without it.
export const realTree = (root: string, add?: readonly string[], env: Record<string, string> = {}) => {
  const copy = path.join(mkdtempSync(path.join(tmpdir(), "reviewer-copy-")), "repo")
  // Symlinks are copied as they are; Node would otherwise rewrite a relative target as an absolute one.
  cpSync(root, copy, { recursive: true, verbatimSymlinks: true })
  const run = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: copy,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: copy, GIT_CONFIG_NOSYSTEM: "1", ...env },
    }).trim()
  if (add !== undefined) {
    run("add", "-A", "--", ...add)
  }
  return run("write-tree")
}

// Ages every file under a directory, so a later write or refreshed time shows up in filesUnder.
export const age = (root: string) => {
  const old = new Date("2020-01-01T00:00:00Z")
  for (const file of filesUnder(root)) {
    utimesSync(path.join(root, file.split(" ")[0] ?? ""), old, old)
  }
}

export interface Call {
  readonly name: string
  readonly args?: Record<string, unknown>
  // Hold this call until `invoke` prints the text, because progress still queued when a run ends is dropped.
  readonly after?: string
}

interface ToolMessage {
  readonly role: string
  readonly content?: unknown
}

// What every `invoke` process has printed so far, and a wait for text that has yet to arrive.
const transcript = () => {
  const arrivals = new EventTarget()
  let text = ""
  return {
    add: (chunk: string) => {
      text += chunk
      arrivals.dispatchEvent(new Event("text"))
    },
    until: async (expected: string) => {
      while (!text.includes(expected)) {
        await once(arrivals, "text")
      }
    },
  }
}

// An OpenAI-compatible endpoint that answers each request with the next scripted tool call.
const scriptedModel = async (script: readonly Call[], printed: (text: string) => Promise<void>) => {
  const requests: { messages: ToolMessage[]; model: string }[] = []
  const server = createServer((request, response) => {
    let body = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => {
      body += chunk
    })
    request.on("end", async () => {
      const parsed = JSON.parse(body)
      requests.push(parsed)
      const call = script[requests.length - 1]
      if (!call) {
        response.writeHead(500).end(JSON.stringify({ error: { message: "The script has no step left" } }))
        return
      }
      if (call.after !== undefined) {
        await printed(call.after)
      }
      const delta = {
        tool_calls: [
          {
            index: 0,
            id: `call_${requests.length}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
          },
        ],
      }
      const events = [
        { choices: [{ index: 0, delta }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ]
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`)
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (address === null || typeof address === "string") {
    throw new Error("The scripted model has no loopback port")
  }
  return { requests, port: address.port, close: () => server.close() }
}

interface Rpc {
  readonly id: number
  readonly result?: { readonly structuredContent?: Record<string, unknown>; readonly isError?: boolean }
  readonly error?: unknown
}

// One `spindle mcp` server for one repository, registered exactly as an operator would.
const checkout = { project: packageRoot, agent: "code_reviewer" }

// `install` registers another installation, such as a project with the published package, by its qualified agent name.
export const reviewer = async (
  workspace: string,
  script: readonly Call[],
  env: Record<string, string> = {},
  install = checkout,
) => {
  const printed = transcript()
  const model = await scriptedModel(script, printed.until)
  const home = temporary("reviewer-host-")
  const sessions = path.join(home, "sessions")
  mkdirSync(sessions, { mode: 0o700 })
  const config = path.join(home, "config.toml")
  writeFileSync(
    config,
    `[tools.review_code]
project = ${JSON.stringify(install.project)}
agent = ${JSON.stringify(install.agent)}
config_id = "${CONFIG_ID}"
input = "structured"
completion = "interactive"

[providers.script]
type = "openai-compatible"
base_url = "http://127.0.0.1:${model.port}/v1"
api_key_env = "SCRIPT_KEY"

[[routes]]
provider = "openai_compatible"
model = "claude-opus-5-5"
via = "script"
`,
  )
  const args = ["--conditions=spindle-source", cli, "mcp", "--workspace", workspace]
  const child = spawn(process.execPath, [...args, "--sessions-dir", sessions, "--session-ttl", "600"], {
    env: { ...process.env, SPINDLE_CONFIG: config, SCRIPT_KEY: "offline", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  const waiting = new Map<number, (row: Rpc) => void>()
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk
    const lines = stdout.split("\n")
    stdout = lines.pop() ?? ""
    for (const line of lines.filter(Boolean)) {
      const row: Rpc = JSON.parse(line)
      waiting.get(row.id)?.(row)
    }
  })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk
  })
  let next = 1
  const send = (method: string, params: unknown) => {
    const id = next++
    const reply = Promise.withResolvers<Rpc>()
    waiting.set(id, reply.resolve)
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    return reply.promise
  }
  await send("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  })
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
  const call = async (name: string, input: Record<string, unknown>) => {
    const row = await send("tools/call", { name, arguments: input })
    if (!row.result?.structuredContent) {
      throw new Error(`${name} failed: ${JSON.stringify(row)}\n${stderr}`)
    }
    return row.result.structuredContent
  }
  // One `spindle invoke --jsonl` process against the same registration, model script and session directory.
  const invoke = async (alias: string, input: Record<string, unknown>) => {
    const running = execFileAsync(
      process.execPath,
      [
        ...["--conditions=spindle-source", cli, "invoke", alias, "--jsonl", "--input", JSON.stringify(input)],
        ...["--workspace", workspace, "--sessions-dir", sessions, "--session-ttl", "600"],
      ],
      { env: { ...process.env, SPINDLE_CONFIG: config, SCRIPT_KEY: "offline", ...env } },
    )
    running.child.stdout?.on("data", printed.add)
    const { stdout: out } = await running
    return out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  }
  return {
    invoke,
    list: () => send("tools/list", {}),
    review: (input: Record<string, unknown> = {}) => call("review_code", input),
    answer: (continuation: unknown, answers: readonly { id: string; answer: string }[]) =>
      call("spindle_answer", { continuation, answers }),
    // The text of every tool result the model had seen when it made request `index`.
    toolResults: (index: number) =>
      (model.requests[index]?.messages ?? [])
        .filter((message) => message.role === "tool")
        .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))),
    requests: model.requests,
    close: async () => {
      const exited = once(child, "exit")
      child.stdin.end()
      await exited
      model.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

// Closes every server opened through the returned helper when the test ends.
export const reviewers = () => {
  const servers: { close: () => Promise<void> }[] = []
  afterEach(async () => await Promise.all(servers.splice(0).map((server) => server.close())))
  const open = async (workspace: string, script: readonly Call[], env: Record<string, string> = {}) => {
    const server = await reviewer(workspace, script, env)
    servers.push(server)
    return server
  }
  return open
}

// A temporary directory for the calling test, removed when it ends, with the reviewer's snapshots inside it.
export const reviewerTemp = () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "reviewer-tmp-")))
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const snapshots = () =>
    readdirSync(dir)
      .filter((name) => name.startsWith("spindle-code-reviewer-"))
      .flatMap((root) =>
        readdirSync(path.join(dir, root))
          .filter((name) => name.startsWith("snapshot-"))
          .map((name) => path.join(dir, root, name)),
      )
  return { dir, snapshots }
}

export const lastResult = (server: Awaited<ReturnType<typeof reviewer>>, index: number) =>
  server.toolResults(index).at(-1) ?? ""

export const halved =
  "export const average = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length\nexport const half = (n) => n / 2\n"

// 3000 lines of 42 characters: the diff is about 132,000 characters, so it takes three pages of at most 50,000.
export const largeText = (count = 3000) => {
  const lines = Array.from(
    { length: count },
    (_, index) => `export const line${String(index + 1).padStart(4, "0")} = "${"x".repeat(16)}"`,
  )
  return `${lines.join("\n")}\n`
}
