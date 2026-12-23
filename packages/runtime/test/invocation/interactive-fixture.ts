import { defineTool } from "@standardagents/spec"
import { Clock, Duration, Effect, FileSystem, Layer, Path } from "effect"
import { z } from "zod"
import { ok } from "#conformance/scenarios/harness.ts"
import type { project, Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { ScriptStep } from "#conformance/ScriptedProvider.ts"
import { startInteractive } from "#runtime/invocation/interactive.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { Registry } from "#runtime/registry/service.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { randomKey, raw, settings } from "#runtime/test/store/sealed-fixtures.ts"

const question = z.object({ id: z.string(), prompt: z.string() })

export const askCaller = defineTool({
  description: "Ask the caller one batch of questions",
  args: z.object({
    questions: z.array(question),
    progress: z.string().optional(),
    result: z.record(z.string(), z.unknown()).optional(),
  }),
  execute: async (_state, turn) => ok(JSON.stringify({ turn })),
})

export const interactiveSetup = (steps: readonly ScriptStep[]) => {
  const provider = new ScriptedProvider(steps)
  const setup: Setup = {
    provider,
    side: { stopTool: "ask_caller", stopToolResponseProperty: "turn" },
    tools: {
      ask_caller: askCaller,
      finish: defineTool({
        description: "Close the session with the final result",
        args: z.object({ result: z.record(z.string(), z.unknown()) }),
        execute: async (state, { result }) => {
          await state.stopSession({ result: JSON.stringify(result) })
          return ok("done")
        },
      }),
    },
  }
  return { provider, setup }
}

type Project = ReturnType<typeof project>

export const input = { message: "Plan the web-api upgrade" }
export const questions = [{ id: "target", prompt: "Which Node version does CI run?" }]

export const hostFor = Effect.fnUntraced(function* (definitions: Project, agent = "assistant") {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const root = path.join(base, "project")
  const workspace = path.join(base, "workspace")
  const directory = path.join(base, "sessions")
  for (const dir of [root, workspace, directory]) {
    yield* fs.makeDirectory(dir, { mode: 0o700 })
  }
  const registry = Layer.effect(
    Registry,
    Registry.useSync((loaded) => ({ ...loaded, root })),
  ).pipe(Layer.provide(registryOf(definitions)))
  const tool = { agent, project: root, input: "message" as const, completion: "session" as const }
  return {
    alias: "plan_upgrade",
    tools: new Map([["plan_upgrade", tool]]),
    workspace: yield* resolveWorkspace(workspace),
    directory,
    settings: settings(randomKey()),
    registry,
    deadline: (yield* Clock.monotonicTimeNanos) + 10_000_000_000n,
    ttl: Duration.minutes(5),
  }
})

type Host = Effect.Success<ReturnType<typeof hostFor>>

export const sessionFile = Effect.fnUntraced(function* (host: Pick<Host, "directory">) {
  const fs = yield* FileSystem.FileSystem
  // Bun leaves the -wal and -shm files beside a closed database.
  const files = (yield* fs.readDirectory(host.directory)).filter((name) => name.endsWith(".sqlite"))
  if (files.length === 0) {
    return undefined
  }
  if (files.length !== 1) {
    return yield* Effect.die(new Error("Expected one conversation store"))
  }
  return (yield* Path.Path).join(host.directory, files[0] ?? "")
})

export const committed = Effect.fnUntraced(function* (host: Host) {
  const file = yield* sessionFile(host)
  if (!file) {
    return undefined
  }
  return yield* raw(file, (sql) =>
    Effect.all(
      {
        roots: sql<{ run_state: string; session_id: string | null; session_due: string | null }>`
        SELECT run_state, session_id, session_due FROM threads WHERE parent_id IS NULL`,
        rounds: sql<{ state: string; due: string }>`SELECT state, due FROM invocation_rounds`,
      },
      { concurrency: 1 },
    ),
  )
})

const both = [
  { id: "target", prompt: "Which Node version does CI run?" },
  { id: "compat", prompt: "Which older versions must still work?" },
]
const target = { id: "target", answer: "24" }
const compat = { id: "compat", answer: "Keep Node 22" }
const delivered = JSON.stringify({ answers: [target, compat] })

export const upgrade = { both, target, compat, delivered }

export const begin = Effect.fnUntraced(function* (host: Host) {
  const result = yield* startInteractive(host, input)
  if (!result.ok || result.response.status !== "needs_input") {
    throw new Error("Expected a question")
  }
  return result.response.continuation
})

export const answerHistory = Effect.fnUntraced(function* (host: Pick<Host, "directory">) {
  const file = yield* sessionFile(host)
  if (!file) {
    throw new Error("Expected a session file")
  }
  const state = yield* raw(file, (sql) =>
    Effect.all(
      {
        roots: sql<{
          id: string
          session_id: string | null
        }>`SELECT id, session_id FROM threads WHERE parent_id IS NULL`,
        rounds: sql<{
          session: string
          state: string
          expires_at: number | null
          response: string | null
          owner_started: string | null
        }>`
          SELECT session, state, expires_at, response, owner_started FROM invocation_rounds ORDER BY rowid`,
        holders: sql`SELECT id FROM holders`,
        answers: sql<{ content: string }>`SELECT content FROM messages WHERE role = 'user' ORDER BY seq`,
      },
      { concurrency: 1 },
    ),
  )
  return { ...state, answers: state.answers.map(({ content }) => content) }
})
