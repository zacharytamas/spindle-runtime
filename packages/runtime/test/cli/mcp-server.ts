import { Config, Effect } from "effect"
import { PlatformLive, serveMcp } from "#platform"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"

await Effect.runPromise(
  Effect.gen(function* () {
    const root = yield* Config.String("SPINDLE_GATE_DIR")
    const workspace = yield* resolveWorkspace(root)
    const plan = {
      project: root,
      agent: "planner",
      description: "Plan an upgrade.",
      input: "message",
      completion: "interactive",
    } as const
    const tools = new Map<string, ToolRegistration>([
      ["upgrade", plan],
      ["plan", plan],
      ["legacy", { ...plan, agent: "legacy", completion: "session" }],
    ])
    yield* serveMcp({
      tools,
      workspace,
      version: "test",
      routes: new Map(),
      timeoutMs: 30_000,
      sessions: { directory: `${root}/sessions`, ttlSeconds: 300 },
    })
  }).pipe(Effect.provide(PlatformLive)),
)
