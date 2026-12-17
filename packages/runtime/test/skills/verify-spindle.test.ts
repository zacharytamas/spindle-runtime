import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { PlatformLive, platformName } from "#platform"

// The verify-spindle skill's helpers decide what an agent may delete and kill and whether a drive counts as proof.
// These tests cover the parts that need no build (CI tests run before `pnpm build`): name checks, run.sh capture and
// isolation, down.sh ownership, and the MCP client's failure exits. Launch and doctor need dist and are exercised by
// running the skill itself.

const VERIFY_ROOT = "/tmp/spindle-verify"

const paths = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
  const scripts = path.join(root, ".claude", "skills", "verify-spindle", "scripts")
  return { path, root, script: (name: string) => path.join(scripts, name) }
})

// Runs a command to its end from the repository root and returns its exit code and output.
const exec = (command: string, args: readonly string[], env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const { root } = yield* paths
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, [...args], { cwd: root, env, extendEnv: true }))
    const [out, err] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
      { concurrency: 2 },
    )
    return { code: Number(yield* handle.exitCode), out, err }
  }).pipe(Effect.scoped)

const helper = (name: string, args: readonly string[], env?: Record<string, string>) =>
  Effect.flatMap(paths, ({ script }) => exec("bash", [script(name), ...args], env))

// A run folder as up.sh leaves it, without processes or a build, removed when the scope closes.
const fakeRun = (id: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const run = `${VERIFY_ROOT}/${id}`
    yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(run, { recursive: true })))
    yield* fs.makeDirectory(`${run}/state`, { recursive: true })
    yield* fs.makeDirectory(`${run}/evidence`, { recursive: true })
    yield* fs.writeFileString(`${run}/.verify-spindle`, `${id}\n`)
    return run
  })

const uniqueId = (label: string) => `test-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

// A long-lived process with <marker> in its arguments, killed when the scope closes.
const keepAlive = (marker: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make(platformName, ["-e", "setTimeout(() => {}, 120000)", marker], { stdout: "ignore" }),
    )
    const started = yield* exec("ps", ["-o", "lstart=", "-p", String(handle.pid)])
    return { handle, pid: String(handle.pid), start: started.out.replace(/\n+$/u, "") }
  })

const record = (run: string, name: string, pid: string, start: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(`${run}/state/${name}.pid`, pid)
    yield* fs.writeFileString(`${run}/state/${name}.start`, start)
  })

describe("verify-spindle run names", () => {
  it.effect("refuses a run id that is not one plain path component before touching the disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const escaped = uniqueId("escape")
      const result = yield* helper("up.sh", [`../${escaped}`, "cli"])
      expect(result.code).toBe(1)
      expect(result.err).toContain("must match")
      expect(yield* fs.exists(`/tmp/${escaped}`)).toBe(false)
      expect((yield* helper("down.sh", [""])).code).toBe(1)
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("refuses an evidence label that would leave the evidence folder", () =>
    Effect.gen(function* () {
      const id = uniqueId("label")
      yield* fakeRun(id)
      const result = yield* helper("run.sh", [id, "../escape", "true"])
      expect(result.code).toBe(1)
      expect(result.err).toContain("label '../escape' must match")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})

describe("verify-spindle run.sh", () => {
  it.effect("records the command, output, and exit code privately, without inherited credentials", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const id = uniqueId("capture")
      const run = yield* fakeRun(id)
      const result = yield* helper(
        "run.sh",
        [
          id,
          "probe",
          "bash",
          "-c",
          'echo out; echo err >&2; echo "key=$(printenv ANTHROPIC_API_KEY || echo unset) run=$RUN"; exit 3',
        ],
        { ANTHROPIC_API_KEY: "inherited-secret", OPENROUTER_API_KEY: "inherited-secret" },
      )
      expect(result.code).toBe(3)
      expect(result.out).toBe(`out\nkey=unset run=${run}\nexit 3\n`)
      expect(yield* fs.readFileString(`${run}/evidence/probe.out`)).toBe(`out\nkey=unset run=${run}\n`)
      expect(yield* fs.readFileString(`${run}/evidence/probe.err`)).toBe("err\n")
      expect(yield* fs.readFileString(`${run}/evidence/probe.exit`)).toBe("3\n")
      expect(yield* fs.readFileString(`${run}/evidence/probe.cmd`)).toMatch(/^bash -c /u)
      const info = yield* fs.stat(`${run}/evidence/probe.out`)
      expect(info.mode & 0o077).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("refuses a run that was never launched or was torn down", () =>
    Effect.gen(function* () {
      const result = yield* helper("run.sh", [uniqueId("missing"), "probe", "true"])
      expect(result.code).toBe(1)
      expect(result.err).toContain("no live run")
    }).pipe(Effect.provide(PlatformLive)),
  )
})

describe("verify-spindle down.sh", () => {
  it.effect("stops its own process, spares a sibling run's and a recycled pid, and keeps the evidence", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const id = uniqueId("own")
      const run = yield* fakeRun(id)
      const ours = yield* keepAlive(`${run}/state/server.sqlite`)
      // A sibling whose id extends this one, so a bare prefix match on the run folder would claim it.
      const sibling = yield* keepAlive(`${run}0/state/server.sqlite`)
      yield* record(run, "serve", ours.pid, ours.start)
      yield* record(run, "endpoint", sibling.pid, sibling.start)
      yield* fs.writeFileString(`${run}/evidence/proof.txt`, "kept")

      const result = yield* helper("down.sh", [id])
      expect(result.code).toBe(0)
      expect(result.out).toContain(`stopped serve pid ${ours.pid}`)
      expect(result.out).toContain(`skipped endpoint pid ${sibling.pid}: not running or not ours`)
      expect(yield* ours.handle.isRunning).toBe(false)
      expect(yield* sibling.handle.isRunning).toBe(true)
      expect(yield* fs.exists(`${run}/state`)).toBe(false)
      expect(yield* fs.readFileString(`${run}/evidence/proof.txt`)).toBe("kept")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("spares a process with the run's path whose start time differs from the recorded one", () =>
    Effect.gen(function* () {
      const id = uniqueId("recycled")
      const run = yield* fakeRun(id)
      const stranger = yield* keepAlive(`${run}/state/server.sqlite`)
      yield* record(run, "serve", stranger.pid, "Thu Jan  1 00:00:00 1970")
      const result = yield* helper("down.sh", [id])
      expect(result.out).toContain(`skipped serve pid ${stranger.pid}`)
      expect(yield* stranger.handle.isRunning).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("refuses a folder that is not a verify-spindle run and leaves it alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const id = uniqueId("foreign")
      const run = `${VERIFY_ROOT}/${id}`
      yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(run, { recursive: true })))
      yield* fs.makeDirectory(`${run}/state`, { recursive: true })
      const result = yield* helper("down.sh", [id])
      expect(result.code).toBe(1)
      expect(result.err).toContain("is not a verify-spindle run")
      expect(yield* fs.exists(`${run}/state`)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})

// A stand-in for `spindle mcp`: answers initialize, tools/list (one tool, echo), and tools/call (echoes the arguments).
// FAKE_MCP=error marks the call result isError; FAKE_MCP=exit exits instead of answering initialize.
const FAKE_SERVER = `import { createInterface } from "node:readline"
const mode = process.env.FAKE_MCP
const reply = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line)
  if (message.method === "initialize") {
    if (mode === "exit") process.exit(3)
    reply({ id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } } })
  } else if (message.method === "tools/list") {
    reply({ id: message.id, result: { tools: [{ name: "echo" }] } })
  } else if (message.method === "tools/call") {
    const content = [{ type: "text", text: JSON.stringify(message.params.arguments) }]
    reply({ id: message.id, result: mode === "error" ? { content, isError: true } : { content } })
  }
})
`

const mcp = (mode: string, argumentsJson: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { path, script } = yield* paths
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "verify-spindle-mcp-" })
    const server = path.join(dir, "fake-spindle.mjs")
    const transcript = path.join(dir, "transcript.jsonl")
    yield* fs.writeFileString(server, FAKE_SERVER)
    const result = yield* exec(
      platformName,
      [script("mcp.mjs"), server, dir, "echo", argumentsJson, transcript, path.join(dir, "stderr")],
      { FAKE_MCP: mode },
    )
    const lines = (yield* fs.readFileString(transcript)).trimEnd().split("\n")
    return {
      code: result.code,
      entries: lines.map((line) => JSON.parse(line) as { direction: string; message: unknown }),
    }
  })

describe("verify-spindle MCP client", () => {
  it.effect("completes the handshake and call, with multi-line arguments, as JSON lines", () =>
    Effect.gen(function* () {
      const { code, entries } = yield* mcp("ok", '{\n  "message": "hi"\n}')
      expect(code).toBe(0)
      expect(entries.map((entry) => entry.direction)).toEqual(["send", "recv", "send", "send", "recv", "send", "recv"])
      expect(entries.at(-1)?.message).toMatchObject({ id: 3, result: { content: [{ text: '{"message":"hi"}' }] } })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("exits 1 when the tool call returns an error result", () =>
    Effect.gen(function* () {
      const { code, entries } = yield* mcp("error", '{"message":"hi"}')
      expect(code).toBe(1)
      expect(entries.at(-1)).toEqual({ direction: "error", message: "echo returned an error result" })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("exits 1 when the server exits before answering", () =>
    Effect.gen(function* () {
      const { code, entries } = yield* mcp("exit", '{"message":"hi"}')
      expect(code).toBe(1)
      expect(entries.at(-1)?.direction).toBe("error")
      expect(String(entries.at(-1)?.message)).toContain("exited (3) before answering")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})
