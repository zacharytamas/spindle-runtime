// MCP stdio client for mcp.sh: node mcp.mjs <cli> <workspace> <tool> <arguments-json> <transcript> <stderr-file>
// Starts `spindle mcp`, sends initialize, notifications/initialized, tools/list, and one tools/call over ordinary pipes,
// waiting for each response. Appends {direction, message} JSON lines to the transcript and prints them. Exits 1 on a
// protocol error, a tool error result, a timeout, or the server exiting early.
import { spawn } from "node:child_process"
import { appendFileSync, openSync } from "node:fs"
import { createInterface } from "node:readline"

const RESPONSE_MS = 300_000
const EXIT_MS = 10_000
const [cli, workspace, tool, argumentsJson, transcript, stderrFile] = process.argv.slice(2)

const record = (direction, message) => {
  const line = JSON.stringify({ direction, message })
  appendFileSync(transcript, `${line}\n`)
  console.log(line)
}

const fail = (reason) => {
  record("error", reason)
  process.exit(1)
}

let toolArguments
try {
  toolArguments = JSON.parse(argumentsJson)
} catch (error) {
  fail(`arguments are not JSON: ${error.message}`)
}

const child = spawn(process.execPath, [cli, "mcp", "--workspace", workspace], {
  stdio: ["pipe", "pipe", openSync(stderrFile, "w")],
})
const waiting = new Map()
child.on("exit", (code, signal) => {
  for (const { reject } of waiting.values()) {
    reject(new Error(`spindle mcp exited (${signal ?? code}) before answering`))
  }
})
createInterface({ input: child.stdout }).on("line", (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    record("recv", { unparsed: line })
    return
  }
  record("recv", message)
  waiting.get(message.id)?.resolve(message)
})

const send = (message) => {
  record("send", message)
  child.stdin.write(`${JSON.stringify(message)}\n`)
}

const request = (id, method, params) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no response to ${method} within ${RESPONSE_MS} ms`)), RESPONSE_MS)
    waiting.set(id, {
      resolve: (message) => {
        clearTimeout(timer)
        waiting.delete(id)
        if (message.error) {
          reject(new Error(`${method} answered error ${JSON.stringify(message.error)}`))
        } else {
          resolve(message.result)
        }
      },
      reject,
    })
    send({ jsonrpc: "2.0", id, method, params })
  })

const main = async () => {
  await request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "verify-spindle", version: "0" },
  })
  send({ jsonrpc: "2.0", method: "notifications/initialized" })
  const { tools } = await request(2, "tools/list", {})
  if (!tools.some((entry) => entry.name === tool)) {
    throw new Error(`tools/list has no ${tool}`)
  }
  const result = await request(3, "tools/call", { name: tool, arguments: toolArguments })
  if (result.isError) {
    throw new TypeError(`${tool} returned an error result`)
  }
  child.stdin.end()
  await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), EXIT_MS)
    child.on("exit", () => resolve(clearTimeout(timer)))
  })
}

main().catch((error) => {
  child.kill()
  fail(error.message)
})
