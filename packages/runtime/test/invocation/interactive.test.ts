import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import { Clock, Duration, Effect, Fiber, FileSystem, Layer, Path } from "effect"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { gate, ok, project, sleep } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import type { ScriptStep } from "#conformance/ScriptedProvider.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { startInteractive } from "#runtime/invocation/interactive.ts"
import { openSessionStore } from "#runtime/invocation/session-store.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { Registry } from "#runtime/registry/service.ts"
import { calls, fnTool, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { askCaller, interactiveSetup } from "#runtime/test/invocation/interactive-fixture.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { randomKey, raw, settings } from "#runtime/test/store/sealed-fixtures.ts"

type Project = ReturnType<typeof project>

const input = { message: "Plan the web-api upgrade" }
const questions = [{ id: "target", prompt: "Which Node version does CI run?" }]

const hostFor = Effect.fnUntraced(function* (definitions: Project, agent = "assistant") {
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

const sessionFile = Effect.fnUntraced(function* (host: Host) {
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

const committed = Effect.fnUntraced(function* (host: Host) {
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

const questionTool = (execute: () => Promise<unknown>) =>
  defineTool({
    description: "Ask the caller",
    args: z.object({}),
    execute: async () => ok(JSON.stringify({ turn: await execute() })),
  })

describe("start an interactive invocation", () => {
  it.effect("persists the first question as a waiting round before returning its token", () => {
    const turn = { progress: "Reviewing web-api", result: { package: "web-api" }, questions }
    const { provider, setup } = interactiveSetup([calls("ask_caller", turn)])
    return Effect.gen(function* () {
      const host = yield* hostFor(project(setup))
      const started = yield* startInteractive(host, input)
      expect(started).toStrictEqual({
        ok: true,
        response: { status: "needs_input", continuation: expect.any(String), ...turn },
      })
      expect.assert(started.ok)
      expect(provider.requests).toHaveLength(1)
      expect(provider.requests[0]?.messages.at(-1)?.content).toBe(input.message)
      expect(yield* committed(host)).toEqual({
        roots: [{ run_state: "idle", session_id: expect.any(String), session_due: "b" }],
        rounds: [{ state: "waiting", due: "b" }],
      })
      expect.assert(started.response.status === "needs_input")
      const session = yield* openSessionStore(host, started.response.continuation)
      expect(yield* session.rounds.get(session.round)).toMatchObject({
        state: "waiting",
        due: "b",
        questionIds: ["target"],
        binding: { stopTool: "ask_caller", stopToolResponseProperty: "turn" },
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("returns an immediate session result with no waiting round", () => {
    const result = { target: "24", compatibility: ["22"] }
    const { provider, setup } = interactiveSetup([calls("finish", { result })])
    return Effect.gen(function* () {
      const host = yield* hostFor(project(setup))
      expect(yield* startInteractive(host, input)).toStrictEqual({
        ok: true,
        response: { status: "completed", result },
      })
      expect(provider.requests).toHaveLength(1)
      expect(yield* committed(host)).toEqual({
        roots: [{ run_state: "idle", session_id: null, session_due: null }],
        rounds: [],
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("resolves a package-qualified stop tool that a packed agent's prompt offers", () => {
    const turn = { questions }
    const provider = new ScriptedProvider([calls("ask_caller", turn)])
    const stop = { stopTool: "pack/ask_caller", stopToolResponseProperty: "turn" }
    const pack = {
      packageId: "pack",
      entryAgents: ["planner"],
      agents: [defineAgent({ name: "planner", sideA: { prompt: "planner", ...stop }, sideB: { human: true } })],
      prompts: [
        definePrompt({
          name: "planner",
          model: "packed",
          prompt: "Plan.",
          toolDescription: "Plan",
          tools: ["ask_caller"],
        }),
      ],
      models: [defineModel({ name: "packed", model: "packed", provider: provider.factory })],
      tools: { ask_caller: askCaller },
    }
    return Effect.gen(function* () {
      const definitions = Object.assign(project({ provider: new ScriptedProvider([]) }), { packages: [pack] })
      const host = yield* hostFor(definitions, "pack/planner")
      const started = yield* startInteractive(host, input)
      expect(started).toMatchObject({ ok: true, response: { status: "needs_input", ...turn } })
      expect.assert(started.ok && started.response.status === "needs_input")
      const session = yield* openSessionStore(host, started.response.continuation)
      expect(yield* session.rounds.get(session.round)).toMatchObject({ binding: stop })
      expect(provider.requests).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("rejects invalid sides and question bindings before creating a store", () => {
    const base = interactiveSetup([]).setup
    const cases: Setup[] = [
      { ...base, agent: { sideB: { prompt: "assistant" } } },
      { ...base, side: { stopTool: "ask_caller" } },
      { ...base, side: { stopTool: "ask_caller", stopToolResponseProperty: "" } },
      { ...base, prompt: { tools: ["finish"] } },
      { ...base, side: { stopTool: "missing", stopToolResponseProperty: "turn" } },
    ]
    return Effect.gen(function* () {
      for (const setup of cases) {
        const host = yield* hostFor(project(setup))
        expect(yield* startInteractive(host, input)).toMatchObject({ ok: false, code: "invalid_config" })
        expect(yield* committed(host)).toBeUndefined()
      }
      expect(base.provider.requests).toHaveLength(0)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("classifies input, cancellation and an unknown alias before loading the project", () => {
    const { setup } = interactiveSetup([])
    return Effect.gen(function* () {
      const host = yield* hostFor(project(setup))
      let loads = 0
      const registry = Layer.merge(
        host.registry,
        Layer.effectDiscard(
          Effect.sync(() => {
            loads += 1
          }),
        ),
      )
      const counted = { ...host, registry }
      for (const payload of [null, {}, { message: " " }, { ...input, extra: 1 }]) {
        expect(yield* startInteractive(counted, payload)).toMatchObject({ ok: false, code: "invalid_input" })
      }
      expect(yield* startInteractive({ ...counted, signal: AbortSignal.abort() }, input)).toMatchObject({
        code: "cancelled",
      })
      expect(yield* startInteractive({ ...counted, alias: "other" }, input)).toMatchObject({ code: "invalid_config" })
      expect(loads).toBe(0)
      const stalled = Layer.merge(host.registry, Layer.effectDiscard(Effect.never))
      const waiting = yield* Effect.forkScoped(startInteractive({ ...host, registry: stalled }, input))
      yield* TestClock.adjust("10 seconds")
      expect(yield* Fiber.join(waiting)).toMatchObject({ ok: false, code: "timeout" })
      expect(yield* committed(host)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("publishes no question or result for any other settlement", () => {
    const noop = fnTool(async () => {})
    const cases: readonly [string, Partial<Setup>, ScriptStep[]][] = [
      ["an ordinary reply", {}, [{ text: "plain reply" }]],
      ["a malformed question", {}, [calls("ask_caller", { questions: [] })]],
      [
        "a failed stop tool",
        { tools: { ask_caller: questionTool(() => Promise.reject(new Error("boom"))) } },
        [calls("ask_caller")],
      ],
      ["a side step cap", { tools: { noop }, side: { maxSteps: 1 } }, [calls("noop")]],
      [
        "a forced human turn",
        { tools: { force: fnTool(async (state) => state.execution?.forceTurn("b")) } },
        [calls("force")],
      ],
      [
        "a session result that is not an object",
        { tools: { close: fnTool(async (state) => state.stopSession({ result: "[1]" })) } },
        [calls("close")],
      ],
    ]
    return Effect.gen(function* () {
      for (const [name, extra, steps] of cases) {
        const { setup } = interactiveSetup(steps)
        const merged = {
          ...setup,
          ...extra,
          tools: { ...setup.tools, ...extra.tools },
          side: { ...setup.side, ...extra.side },
        }
        const host = yield* hostFor(project(merged))
        expect(yield* startInteractive(host, input), name).toMatchObject({ ok: false, code: "no_result" })
        expect((yield* committed(host))?.rounds, name).toStrictEqual([])
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("rejects a reassigned alias before creating a root for the old agent", () =>
    Effect.gen(function* () {
      const { setup, provider } = interactiveSetup([calls("ask_caller", { questions })])
      const host = yield* hostFor(project(setup))
      const pending = startInteractive(host, input)
      const selected = host.tools.get(host.alias)
      expect.assert(selected)
      host.tools.set(host.alias, { ...selected, agent: "other" })
      expect(yield* pending).toMatchObject({ ok: false, code: "invalid_config" })
      expect(provider.requests).toHaveLength(0)
      expect(yield* committed(host)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("publishes nothing if the registration or declared stop property changes during the turn", () =>
    Effect.gen(function* () {
      for (const change of ["alias", "binding"]) {
        const { setup } = interactiveSetup([calls("ask_caller")])
        const ask = questionTool(async () => {
          if (change === "alias") {
            host.tools.delete(host.alias)
          } else {
            Object.assign(definitions.agents[0]?.sideA ?? {}, { stopToolResponseProperty: "other" })
          }
          return { questions }
        })
        const definitions = project({ ...setup, tools: { ask_caller: ask } })
        const host = yield* hostFor(definitions)
        expect(yield* startInteractive(host, input), change).toMatchObject({ ok: false, code: "failed" })
        expect((yield* committed(host))?.rounds).toStrictEqual([])
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("publishes only after the supervisor releases its holder and reads the final classifications", () =>
    Effect.gen(function* () {
      const classify = "AFTER DELETE ON holders BEGIN UPDATE thread_env SET type = 'secret' WHERE name = 'LATE'; END"
      const triggers = {
        release: "BEFORE DELETE ON holders BEGIN SELECT RAISE(ABORT, 'blocked'); END",
        wrongSide: "AFTER DELETE ON holders BEGIN UPDATE threads SET session_due = 'a'; END",
        write: "BEFORE INSERT ON invocation_rounds BEGIN SELECT RAISE(ABORT, 'blocked'); END",
        classify,
        duplicateIds: classify,
      }
      for (const [name, trigger] of Object.entries(triggers)) {
        const ready = gate()
        const proceed = gate()
        const secret = "classified-at-close"
        const { setup } = interactiveSetup([calls("ask_caller")])
        const ask = defineTool({
          description: "Ask the caller",
          execute: async (state) => {
            await state.setEnv("LATE", secret, { type: "text" })
            ready.release()
            await proceed.opened
            return ok(
              JSON.stringify({
                turn: {
                  questions:
                    name === "duplicateIds"
                      ? [secret, "[redacted]"].map((id) => ({ id, prompt: "Which?" }))
                      : [{ id: "q", prompt: secret }],
                  progress: secret,
                  result: { [secret]: secret },
                },
              }),
            )
          },
        })
        const host = yield* hostFor(project({ ...setup, tools: { ask_caller: ask } }))
        const run = yield* Effect.forkScoped(startInteractive(host, input))
        yield* Effect.promise(() => ready.opened)
        const file = yield* sessionFile(host)
        expect.assert(file)
        yield* raw(file, (sql) => sql.unsafe(`CREATE TRIGGER at_boundary ${trigger}`)).pipe(
          Effect.ensuring(Effect.sync(proceed.release)),
        )
        const result = yield* Fiber.join(run)
        if (name === "classify") {
          expect(result).toMatchObject({
            ok: true,
            response: {
              status: "needs_input",
              progress: "[redacted]",
              result: { "[redacted]": "[redacted]" },
              questions: [{ id: "q", prompt: "[redacted]" }],
            },
          })
        } else {
          expect(result, name).toMatchObject({ ok: false, code: "failed" })
          expect((yield* committed(host))?.rounds, name).toStrictEqual([])
        }
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rejects a question after a handoff leaves another agent active", () => {
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: "transfer", name: "target", arguments: {} }] },
      calls("ask_caller", { questions }),
    ])
    const { setup } = interactiveSetup([])
    const handoff = {
      ...setup,
      provider,
      prompt: { tools: ["ask_caller", "finish", "target"] },
      agents: [
        defineAgent({
          name: "target",
          exposeAsTool: true,
          toolDescription: "Transfer",
          sideA: { prompt: "worker", stopTool: "ask_caller", stopToolResponseProperty: "turn" },
          sideB: { human: true },
        }),
      ],
      prompts: [
        definePrompt({
          name: "worker",
          model: "scripted",
          prompt: "Work.",
          toolDescription: "Work",
          tools: ["ask_caller"],
        }),
      ],
    }
    return Effect.gen(function* () {
      const host = yield* hostFor(project(handoff))
      expect(yield* startInteractive(host, input)).toMatchObject({ ok: false, code: "failed" })
      expect(provider.requests).toHaveLength(2)
      expect((yield* committed(host))?.rounds).toStrictEqual([])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("leaves queued work unpublished", () => {
    const leave = fnTool(async (state) => {
      await state.queueMessage({ role: "user", content: "later" })
      await state.stopSession({ result: "{}" })
    })
    const { setup } = interactiveSetup([calls("leave")])
    return Effect.gen(function* () {
      const host = yield* hostFor(project({ ...setup, tools: { ...setup.tools, leave } }))
      expect(yield* startInteractive(host, input)).toMatchObject({ ok: false, code: "failed" })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.live("reports a child that waits for its human instead of asking the caller", () => {
    const provider = new ScriptedProvider([
      calls("subagent_create", { agent: "asker", name: "one", arguments: { topic: "go" } }),
      calls("ask_caller", { questions }),
    ])
    const { setup, provider: child } = upwardSetup([{ text: "which package?" }], {
      tools: { ask_caller: askCaller },
      setup: {
        provider,
        side: {
          stopTool: "ask_caller",
          stopToolResponseProperty: "turn",
          subagents: [{ agent: "asker", initUserMessageProperty: "topic" }],
        },
      },
    })
    return Effect.gen(function* () {
      const host = yield* hostFor(project(setup))
      expect(yield* startInteractive(host, input)).toMatchObject({ ok: false, code: "needs_input" })
      expect(child.requests).toHaveLength(1)
      expect((yield* committed(host))?.rounds).toStrictEqual([])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.live("discards a question once a child wakes a successor flow on the root", () => {
    const provider = new ScriptedProvider([
      calls("subagent_create", { agent: "asker", name: "one", arguments: { topic: "go" } }),
      calls("ask_caller", { questions }),
      { text: "successor" },
    ])
    const notify = fnTool(async (state) => {
      const parent = await state.getParentThread()
      while ((await parent?.status())?.state === "running") {
        await sleep(5)
      }
      await state.stopSession({ result: "child", notifyParent: "later" })
    })
    const { setup } = upwardSetup([calls("notify")], {
      tools: { notify, ask_caller: askCaller },
      setup: {
        provider,
        side: {
          stopTool: "ask_caller",
          stopToolResponseProperty: "turn",
          subagents: [{ agent: "asker", initUserMessageProperty: "topic" }],
        },
      },
    })
    return Effect.gen(function* () {
      const host = yield* hostFor(project(setup))
      expect(yield* startInteractive(host, input)).toMatchObject({ ok: false, code: "failed" })
      expect(provider.requests).toHaveLength(3)
      expect((yield* committed(host))?.rounds).toStrictEqual([])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("screens a final result against a secret classified after stopSession", () => {
    const secret = "late-secret-value"
    const close = fnTool(async (state) => {
      await state.stopSession({ result: JSON.stringify({ [secret]: `uses ${secret}` }) })
      await state.setEnv("LATE", secret, { type: "secret" })
    })
    const { setup } = interactiveSetup([calls("close")])
    return Effect.gen(function* () {
      const host = yield* hostFor(project({ ...setup, tools: { ...setup.tools, close } }))
      expect(yield* startInteractive(host, input)).toStrictEqual({
        ok: true,
        response: { status: "completed", result: { "[redacted]": "uses [redacted]" } },
      })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("refuses numeric secrets in partial and final results without changing other numbers", () =>
    Effect.gen(function* () {
      const pin = 123_456_789
      const classify = fnTool(async (state) => state.setEnv("PIN", String(pin), { type: "secret" }))
      for (const tool of ["ask_caller", "finish"]) {
        for (const value of [pin, pin + 1]) {
          const result = { nested: [value] }
          const turn = tool === "ask_caller" ? { questions, result } : { result }
          const { setup } = interactiveSetup([calls("classify"), calls(tool, turn)])
          const host = yield* hostFor(project({ ...setup, tools: { ...setup.tools, classify } }))
          const started = yield* startInteractive(host, input)
          if (value === pin) {
            expect(started, tool).toMatchObject({ ok: false, code: "failed" })
            expect((yield* committed(host))?.rounds).toStrictEqual([])
          } else {
            expect(started, tool).toMatchObject({ ok: true, response: { result } })
          }
        }
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rejects final keys and question ids that collide after screening", () => {
    const secret = "late-secret-value"
    const keys = fnTool(async (state) => {
      await state.stopSession({ result: JSON.stringify({ [secret]: 1, "[redacted]": 2 }) })
      await state.setEnv("LATE", secret, { type: "secret" })
    })
    const classify = fnTool(async (state) => state.setEnv("LATE", secret, { type: "secret" }))
    const ids = [secret, "[redacted]"].map((id) => ({ id, prompt: "Which?" }))
    return Effect.gen(function* () {
      for (const steps of [[calls("keys")], [calls("classify"), calls("ask_caller", { questions: ids })]]) {
        const { setup, provider } = interactiveSetup(steps)
        const host = yield* hostFor(project({ ...setup, tools: { ...setup.tools, keys, classify } }))
        const result = yield* startInteractive(host, input)
        expect(result).toMatchObject({ ok: false })
        expect(provider.requests).toHaveLength(steps.length)
        expect(JSON.stringify(result)).not.toContain(secret)
        expect((yield* committed(host))?.rounds).toStrictEqual([])
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })
})
