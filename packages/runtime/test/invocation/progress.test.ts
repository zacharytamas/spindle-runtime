import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, FileSystem, Path } from "effect"
import { gate, project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { invoke } from "#runtime/invocation/invoke.ts"
import { reportProgress } from "#runtime/invocation/progress.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { calls, fnTool } from "#runtime/test/execution/upward-fixtures.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"

const review = Effect.fnUntraced(function* (setup: Setup, send: (line: string) => void) {
  const path = yield* Path.Path
  const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
  const host = {
    alias: "review",
    tool: {
      agent: "assistant",
      project: path.resolve("memory"),
      input: "message" as const,
      completion: "session" as const,
    },
    registry: registryOf(project(setup)),
    workspace: yield* resolveWorkspace(dir),
    deadline: (yield* Clock.monotonicTimeNanos) + 10_000_000_000n,
  }
  return yield* reportProgress(invoke(host, { message: "review" }), send)
})

// Tools wait here for a line to leave, because lines still queued when a run ends are dropped.
const recorder = () => {
  const lines: string[] = []
  const gates = new Map<string, ReturnType<typeof gate>>()
  const gateFor = (line: string) => {
    const known = gates.get(line) ?? gate()
    gates.set(line, known)
    return known
  }
  const send = (line: string) => {
    lines.push(line)
    gateFor(line).release()
  }
  return { lines, send, sent: (line: string) => gateFor(line).opened }
}

describe("progress of an invocation", () => {
  it.effect("names each new tool and leaves out model text and arguments", () => {
    const { lines, send, sent } = recorder()
    const provider = new ScriptedProvider([
      { text: "I suspect a bug", toolCalls: [{ id: "one", name: "read", arguments: { note: "suspicious" } }] },
      calls("read"),
      calls("finish"),
    ])
    const tools = {
      read: fnTool(async (state) => {
        state.emit("progress", "an event for the agent's own clients")
        state.emit("spindle.progress", { not: "a line" })
        await sent("Using read")
      }),
      finish: fnTool(async (state) => {
        await sent("Using finish")
        await state.stopSession({ result: "approve" })
      }),
    }
    return Effect.gen(function* () {
      expect(yield* review({ provider, tools }, send)).toStrictEqual({ ok: true, text: "approve" })
      expect(lines).toStrictEqual(["Using read", "Using finish"])
    }).pipe(Effect.provide(PlatformLive))
  })

  it.effect("prefers the author's lines, redacted and on one line, once there is one", () => {
    const { lines, send, sent } = recorder()
    const provider = new ScriptedProvider([calls("read"), calls("quiet"), calls("finish")])
    const tools = {
      read: fnTool(async (state) => {
        await state.setEnv("KEY", "hunter2-secret", { type: "secret" })
        state.emit("spindle.progress", "Reading\n  config with hunter2-secret")
        await sent("Reading config with [redacted]")
      }),
      quiet: fnTool(async () => undefined),
      finish: fnTool(async (state) => {
        state.emit("spindle.progress", "x".repeat(600))
        await sent("x".repeat(512))
        await state.stopSession({ result: "approve" })
      }),
    }
    return Effect.gen(function* () {
      expect(yield* review({ provider, tools }, send)).toStrictEqual({ ok: true, text: "approve" })
      expect(lines).toStrictEqual(["Using read", "Reading config with [redacted]", "x".repeat(512)])
    }).pipe(Effect.provide(PlatformLive))
  })
})
