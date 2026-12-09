import { describe, expect, it } from "@effect/vitest"
import { defineProvider, defineTool, providerEnv } from "@standardagents/spec"
import type { PromptDefinition, ThreadState } from "@standardagents/spec"
import { ConfigProvider, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { handlerOf, handlerProject } from "#conformance/scenarios/handlers/fixtures.ts"
import {
  attempt,
  firstToolResult,
  gate,
  holding,
  ok,
  project,
  quiet,
  stubTool,
  using,
  usingPeer,
} from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { registryOf, spindleDriver } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"
import { plainSelect } from "#runtime/test/store/env-rows.ts"

const rawEnvRows = (threadId: string) =>
  SqlClient.use((sql) => plainSelect(sql, ["name", "value", "type"], (row) => row.thread_id === threadId))

describe("Typed thread values, setEnv, and secret classification", () => {
  it.effect(
    "rules 1, 2, 3, 4: setEnv persists across executions, defaults new keys to secret, preserves existing type on overwrite, and honors explicit type flips",
    () => {
      const seen: unknown[] = []
      const tools = {
        writer: defineTool({
          description: "Writes typed and untyped env entries",
          execute: async (state: ThreadState) => {
            await state.setEnv("NEW_NO_OPTS", "secret-val-1111")
            await state.setEnv("NEW_EMPTY_OPTS", "secret-val-2222", {})
            await Reflect.apply(state.setEnv, state, ["NEW_UNDEF_TYPE", "secret-val-3333", { type: undefined }])
            await state.setEnv("TEXT_KEY", "initial-text", { type: "text" })
            await state.setEnv("EMPTY_VAL", "", { type: "text" })
            // Overwrite existing 'text' without options or with undefined type -> stays 'text'.
            await state.setEnv("TEXT_KEY", "updated-text-1")
            await state.setEnv("TEXT_KEY", "updated-text-2", {})
            await Reflect.apply(state.setEnv, state, ["TEXT_KEY", "updated-text-3", { type: undefined }])
            // Overwrite existing 'secret' without options -> stays 'secret'.
            await state.setEnv("NEW_NO_OPTS", "secret-val-1111-v2")
            // Flip 'text' -> 'secret' and 'secret' -> 'text'.
            await state.setEnv("FLIP_TO_SECRET", "plain-first", { type: "text" })
            await state.setEnv("FLIP_TO_SECRET", "now-secret-9999", { type: "secret" })
            await state.setEnv("FLIP_TO_TEXT", "secret-first-8888", { type: "secret" })
            await state.setEnv("FLIP_TO_TEXT", "now-plain-text", { type: "text" })
            return ok("written")
          },
        }),
        reader: defineTool({
          description: "Reads env values and types in a later execution",
          execute: async (state: ThreadState) => {
            for (const name of [
              "NEW_NO_OPTS",
              "NEW_EMPTY_OPTS",
              "NEW_UNDEF_TYPE",
              "TEXT_KEY",
              "EMPTY_VAL",
              "FLIP_TO_SECRET",
              "FLIP_TO_TEXT",
            ]) {
              seen.push([name, await state.env(name), await state.envType(name)])
            }
            return ok("read")
          },
        }),
      }
      const provider = new ScriptedProvider([
        { toolCalls: [{ name: "writer", arguments: {} }] },
        { text: "run 1 done" },
        { toolCalls: [{ name: "reader", arguments: {} }] },
        { text: "run 2 done" },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const run1 = yield* sendMessage(thread.id, "write")
        expect(run1.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        const run2 = yield* sendMessage(thread.id, "read")
        expect(run2.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        expect(seen).toStrictEqual([
          ["NEW_NO_OPTS", "secret-val-1111-v2", "secret"],
          ["NEW_EMPTY_OPTS", "secret-val-2222", "secret"],
          ["NEW_UNDEF_TYPE", "secret-val-3333", "secret"],
          ["TEXT_KEY", "updated-text-3", "text"],
          ["EMPTY_VAL", "", "text"],
          ["FLIP_TO_SECRET", "now-secret-9999", "secret"],
          ["FLIP_TO_TEXT", "now-plain-text", "text"],
        ])

        expect(yield* rawEnvRows(thread.id)).toStrictEqual([
          { name: "EMPTY_VAL", value: "", type: "text" },
          { name: "FLIP_TO_SECRET", value: "now-secret-9999", type: "secret" },
          { name: "FLIP_TO_TEXT", value: "now-plain-text", type: "text" },
          { name: "NEW_EMPTY_OPTS", value: "secret-val-2222", type: "secret" },
          { name: "NEW_NO_OPTS", value: "secret-val-1111-v2", type: "secret" },
          { name: "NEW_UNDEF_TYPE", value: "secret-val-3333", type: "secret" },
          { name: "TEXT_KEY", value: "updated-text-3", type: "text" },
        ])
      }).pipe(
        Effect.provide(
          Layer.merge(registryOf(project({ provider, tools })), Layer.provideMerge(supervisorLayer(), inMemory)),
        ),
      )
    },
  )

  it.effect(
    "rules 5, 6: setEnv rejects invalid arguments with InvalidArguments and lone surrogates with KeyNotWellFormed without modifying thread_env",
    () =>
      Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const state = yield* stateAtRest(thread.id)

        yield* Effect.promise(async () => {
          // Seed valid rows including U+FFFD and a valid surrogate pair (emoji) so we can verify no aliasing or mutation.
          await state.setEnv("KEPT", "original", { type: "text" })
          await state.setEnv("\uFFFD", "replacement-char", { type: "text" })
          await state.setEnv("EMOJI_\uD83D\uDE00", "valid-pair", { type: "text" })

          const rejectTag = async (args: readonly unknown[]) => {
            let returned: unknown
            try {
              returned = Reflect.apply(state.setEnv, state, args)
            } catch (error) {
              return `sync-throw:${String(error)}`
            }
            if (!(returned instanceof Promise)) {
              return "not-a-promise"
            }
            try {
              await returned
              return "resolved"
            } catch (error) {
              return typeof error === "object" && error !== null && "_tag" in error
                ? String(error._tag)
                : `untyped:${String(error)}`
            }
          }

          // Rule 5: InvalidArguments for non-empty string propertyName, string value, and valid options.type.
          const invalidCases: readonly (readonly unknown[])[] = [
            ["", "value"],
            [42, "value"],
            [null, "value"],
            [undefined, "value"],
            [{}, "value"],
            ["KEPT", 42],
            ["KEPT", null],
            ["KEPT", undefined],
            ["KEPT", true],
            ["KEPT", { a: 1 }],
            ["KEPT", ["a"]],
            ["KEPT", "value", null],
            ["KEPT", "value", "text"],
            ["KEPT", "value", 123],
            ["KEPT", "value", []],
            ["KEPT", "value", { type: "plain" }],
            ["KEPT", "value", { type: "SECRET" }],
            ["KEPT", "value", { type: "" }],
            ["KEPT", "value", { type: 123 }],
            ["KEPT", "value", { type: null }],
          ]
          for (const args of invalidCases) {
            await expect(rejectTag(args), JSON.stringify(args)).resolves.toBe("InvalidArguments")
          }

          // Rule 6: KeyNotWellFormed for lone UTF-16 surrogates in propertyName.
          for (const badKey of ["\uD800", "\uDC00", "PRE_\uD801_POST", "PRE_\uDFFF"]) {
            await expect(rejectTag([badKey, "value"]), JSON.stringify(badKey)).resolves.toBe("KeyNotWellFormed")
          }
        })

        // Nothing in thread_env was added or changed.
        expect(yield* rawEnvRows(thread.id)).toStrictEqual([
          { name: "EMOJI_\uD83D\uDE00", value: "valid-pair", type: "text" },
          { name: "KEPT", value: "original", type: "text" },
          { name: "\uFFFD", value: "replacement-char", type: "text" },
        ])
      }).pipe(
        Effect.provide(
          Layer.merge(
            registryOf(project({ provider: new ScriptedProvider([]) })),
            Layer.provideMerge(supervisorLayer(), inMemory),
          ),
        ),
      ),
  )

  it("rule 7: setEnv checks WriteOrigin inside SQLite and rejects with ThreadTerminated, HandleExpired, or FlowEnded", async () => {
    // 1. ThreadTerminated on an at-rest handle after termination.
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      await state.setEnv("BEFORE", "kept", { type: "text" })
      await state.terminate()
      await expect(attempt(() => state.setEnv("AFTER_TERM", "blocked"))).resolves.toBe("ThreadTerminated")
      const fresh = await session.state(thread)
      await expect(attempt(() => fresh.setEnv("AFTER_TERM_2", "blocked"))).resolves.toBe("ThreadTerminated")
      await expect(fresh.env("AFTER_TERM")).rejects.toThrow("has no value")
      await expect(fresh.env("BEFORE")).resolves.toBe("kept")
    })

    // 2. HandleExpired on a tool's ThreadState retained after the tool finished.
    let retained: ThreadState | undefined
    const capture = defineTool({
      description: "Captures its ThreadState handle",
      execute: async (state: ThreadState) => {
        retained = state
        return ok("captured")
      },
    })
    await using(
      spindleDriver,
      {
        provider: new ScriptedProvider([{ toolCalls: [{ name: "capture", arguments: {} }] }, { text: "done" }]),
        tools: { capture },
      },
      async (session, thread) => {
        await session.send(thread, "go")
        await expect(attempt(() => retained?.setEnv("LATE", "blocked"))).resolves.toBe("HandleExpired")
        await expect((await session.state(thread)).env("LATE")).rejects.toThrow("has no value")
      },
    )

    // 3. FlowEnded inside SQLite when the running execution is force-recovered (superseded) while the tool is live.
    const entered = gate()
    const release = gate()
    let displacedResult = ""
    const holder = defineTool({
      description: "Waits until displaced, then calls setEnv",
      execute: async (state: ThreadState) => {
        entered.release()
        await release.opened
        displacedResult = await attempt(() => state.setEnv("DISPLACED", "should-not-write"))
        return ok("done")
      },
    })
    await usingPeer(
      spindleDriver,
      {
        provider: new ScriptedProvider([{ toolCalls: [{ name: "holder", arguments: {} }] }, { text: "done" }]),
        tools: { holder },
      },
      async (session, thread, peer) => {
        const running = quiet(session.send(thread, "go"))
        await entered.opened
        await peer.forceRecover(thread)
        release.release()
        await running
        expect(displacedResult).toBe("FlowEnded")
        await expect((await peer.state(thread)).env("DISPLACED")).rejects.toThrow("has no value")
      },
    )
  })

  it("rule 8: setEnv preserves NUL bytes and normalizes lone UTF-16 surrogates in value across executions", async () => {
    const nul = "alpha\u0000beta\u0000gamma"
    const surr = "x\uD800y\uDC00z"
    const pair = "ok\uD83D\uDE80ok"
    let readBack: Record<string, string> = {}
    const tools = {
      write: defineTool({
        description: "Write edge-case string values",
        execute: async (state: ThreadState) => {
          await state.setEnv("NUL", nul, { type: "text" })
          await state.setEnv("SURR", surr, { type: "text" })
          await state.setEnv("PAIR", pair, { type: "text" })
          return ok("wrote")
        },
      }),
      read: defineTool({
        description: "Read edge-case string values",
        execute: async (state: ThreadState) => {
          readBack = {
            nul: await state.env("NUL"),
            surr: await state.env("SURR"),
            pair: await state.env("PAIR"),
          }
          return ok("read")
        },
      }),
    }
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "write", arguments: {} }] },
      { text: "step1" },
      { toolCalls: [{ name: "read", arguments: {} }] },
      { text: "step2" },
    ])
    await using(spindleDriver, { provider, tools }, async (session, thread) => {
      await session.send(thread, "one")
      await session.send(thread, "two")
      expect(readBack).toStrictEqual({
        nul,
        surr: "x\uFFFDy\uFFFDz",
        pair,
      })
    })
  })

  it("rules 12, 13, 14: env precedence is thread_env > agent > toolEntry > prompt > instance; instanceEnv ignores all non-instance sources; envType returns secret for non-thread sources", async () => {
    let toolAReport: Record<string, unknown> = {}
    let toolBReport: Record<string, unknown> = {}
    const tools = {
      tool_a: defineTool({
        description: "Inspects precedence, instanceEnv isolation, and envType with tool-entry env",
        execute: async (state: ThreadState) => {
          toolAReport = {
            env: {
              k1: await state.env("K1"),
              k2: await state.env("K2"),
              k3: await state.env("K3"),
              k4: await state.env("K4"),
              k5: await state.env("K5"),
            },
            instanceEnv: {
              k1: await state.instanceEnv?.("K1"),
              k2: await state.instanceEnv?.("K2"),
              k3: await state.instanceEnv?.("K3"),
              k4: await state.instanceEnv?.("K4"),
              k5: await state.instanceEnv?.("K5"),
              nonInstance: await state.instanceEnv?.("NON_INSTANCE"),
            },
            envType: {
              k1: await state.envType("K1"),
              k2: await state.envType("K2"),
              k3: await state.envType("K3"),
              k4: await state.envType("K4"),
              k5: await state.envType("K5"),
              absent: await state.envType("COMPLETELY_ABSENT"),
            },
          }
          // Dynamic setEnv mid-execution immediately overrides agent.env.
          await state.setEnv("K2", "k2-from-thread-dynamic", { type: "text" })
          toolAReport.k2AfterSetEnv = await state.env("K2")
          toolAReport.k2InstanceAfterSetEnv = await state.instanceEnv?.("K2")
          return ok("done")
        },
      }),
      tool_b: defineTool({
        description: "Inspects precedence without PromptToolConfig.env",
        execute: async (state: ThreadState) => {
          toolBReport = {
            k2: await state.env("K2"),
            k3: await state.env("K3"),
          }
          return ok("done")
        },
      }),
    }
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { name: "tool_a", arguments: {} },
          { name: "tool_b", arguments: {} },
        ],
      },
      { text: "done" },
    ])
    await using(
      spindleDriver,
      {
        provider,
        tools,
        agent: { env: { K1: "k1-agent", K2: "k2-agent", NON_INSTANCE: "ni-agent" } },
        prompt: {
          variables: [
            { name: "K1", type: "text", required: false, description: "K1" },
            { name: "K2", type: "text", required: false, description: "K2" },
            { name: "K3", type: "text", required: false, description: "K3" },
            { name: "K4", type: "text", required: false, description: "K4" },
            { name: "K5", type: "text", required: false, description: "K5" },
          ],
          env: { K1: "k1-prompt", K2: "k2-prompt", K3: "k3-prompt", K4: "k4-prompt", NON_INSTANCE: "ni-prompt" },
          tools: [
            {
              name: "tool_a",
              env: { K1: "k1-entry", K2: "k2-entry", K3: "k3-entry", NON_INSTANCE: "ni-entry" },
            },
            "tool_b",
          ],
        } as Partial<PromptDefinition>,
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        await rest.setEnv("K1", "k1-thread", { type: "text" })
        await rest.setEnv("NON_INSTANCE", "ni-thread", { type: "text" })

        // Verify at-rest precedence and instanceEnv/envType rules too.
        await expect(rest.env("K1")).resolves.toBe("k1-thread")
        await expect(rest.env("K2")).resolves.toBe("k2-agent")
        await expect(rest.env("K5")).resolves.toBe("k5-instance")
        await expect(rest.instanceEnv?.("K1")).resolves.toBe("k1-instance")
        await expect(rest.instanceEnv?.("NON_INSTANCE")).resolves.toBeUndefined()
        await expect(rest.envType("K1")).resolves.toBe("text")
        await expect(rest.envType("K2")).resolves.toBe("secret")
        await expect(rest.envType("K5")).resolves.toBe("secret")

        await session.send(thread, "go")
      },
      {
        instanceEnv: {
          K1: "k1-instance",
          K2: "k2-instance",
          K3: "k3-instance",
          K4: "k4-instance",
          K5: "k5-instance",
        },
      },
    )
    expect(toolAReport).toStrictEqual({
      env: {
        k1: "k1-thread",
        k2: "k2-agent",
        k3: "k3-entry",
        k4: "k4-prompt",
        k5: "k5-instance",
      },
      instanceEnv: {
        k1: "k1-instance",
        k2: "k2-instance",
        k3: "k3-instance",
        k4: "k4-instance",
        k5: "k5-instance",
        nonInstance: undefined,
      },
      envType: {
        k1: "text",
        // Rule 14: absent from thread_env -> 'secret' even though declared type: 'text' in prompt.variables.
        k2: "secret",
        k3: "secret",
        k4: "secret",
        k5: "secret",
        absent: "secret",
      },
      k2AfterSetEnv: "k2-from-thread-dynamic",
      k2InstanceAfterSetEnv: "k2-instance",
    })
    expect(toolBReport).toStrictEqual({
      k2: "k2-from-thread-dynamic",
      k3: "k3-prompt",
    })
  })

  it.effect(
    "rules 15, 16: envType upgrades stored text to secret when any active prompt, exposed tool, nested tool, or provider config marks it secret, while returning text only when uncontested",
    () => {
      const promptSecVal = "prompt-sec-val-1111"
      const exposedSecVal = "exposed-sec-val-2222"
      const nestedSecVal = "nested-sec-val-3333"
      const providerSecVal = "provider-sec-val-4444"
      const plainTextVal = "plain-text-val-5555"
      const storedSecVal = "stored-sec-val-6666"

      const typesBeforeNested: Record<string, string> = {}
      const typesInsideNested: Record<string, string> = {}
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "c1", name: "caller", arguments: {} }] },
        { text: "done" },
      ])
      const tools = {
        exposed_secret_tool: defineTool({
          description: "Marks EXPOSED_SEC as secret",
          variables: [{ name: "EXPOSED_SEC", type: "secret", required: false, description: "Exposed tool secret" }],
          execute: async () => ok("unused"),
        }),
        nested_secret_tool: defineTool({
          description: "Reachable only through invokeTool; marks NESTED_SEC as secret",
          variables: [{ name: "NESTED_SEC", type: "secret", required: false, description: "Nested tool secret" }],
          execute: async (state: ThreadState) => {
            typesInsideNested.nestedSec = await state.envType("NESTED_SEC")
            return ok(`nested saw ${nestedSecVal}`)
          },
        }),
        caller: defineTool({
          description: "Checks envType and invokes nested_secret_tool",
          uses: ["nested_secret_tool"] as string[],
          execute: async (state: ThreadState) => {
            for (const name of [
              "PROMPT_SEC",
              "EXPOSED_SEC",
              "NESTED_SEC",
              "PROVIDER_SEC",
              "PLAIN_TEXT",
              "STORED_SEC",
            ]) {
              typesBeforeNested[name] = await state.envType(name)
            }
            const nestedResult = await state.invokeTool("nested_secret_tool", {})
            typesInsideNested.nestedAfter = await state.envType("NESTED_SEC")
            return ok(
              [
                `p=${promptSecVal}`,
                `e=${exposedSecVal}`,
                `n=${nestedResult.status === "success" ? nestedResult.result : ""}`,
                `pr=${providerSecVal}`,
                `t=${plainTextVal}`,
                `s=${storedSecVal}`,
              ].join(" "),
            )
          },
        }),
      }
      const setup = project({
        provider,
        model: {
          provider: defineProvider({
            name: "prov_sec_check",
            baseProvider: provider.factory,
            config: { apiKey: providerEnv("PROVIDER_SEC", { valueType: "secret" }) },
          }),
        },
        tools,
        prompt: {
          variables: [
            { name: "PROMPT_SEC", type: "secret", required: false, description: "Prompt secret" },
            { name: "PLAIN_TEXT", type: "text", required: false, description: "Plain text" },
            { name: "STORED_SEC", type: "text", required: false, description: "Declared text but stored secret" },
          ],
          tools: ["caller", "exposed_secret_tool"],
        } as Partial<PromptDefinition>,
      })
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const rest = yield* stateAtRest(thread.id)
        yield* Effect.promise(async () => {
          await rest.setEnv("PROMPT_SEC", promptSecVal, { type: "text" })
          await rest.setEnv("EXPOSED_SEC", exposedSecVal, { type: "text" })
          await rest.setEnv("NESTED_SEC", nestedSecVal, { type: "text" })
          await rest.setEnv("PROVIDER_SEC", providerSecVal, { type: "text" })
          await rest.setEnv("PLAIN_TEXT", plainTextVal, { type: "text" })
          await rest.setEnv("STORED_SEC", storedSecVal, { type: "secret" })
        })

        const delivery = yield* sendMessage(thread.id, "go")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        expect(typesBeforeNested).toStrictEqual({
          PROMPT_SEC: "secret",
          EXPOSED_SEC: "secret",
          NESTED_SEC: "text",
          PROVIDER_SEC: "secret",
          PLAIN_TEXT: "text",
          STORED_SEC: "secret",
        })
        expect(typesInsideNested).toStrictEqual({
          nestedSec: "secret",
          nestedAfter: "secret",
        })

        // Stored tool result redacts every secret-classified value and preserves the uncontested 'text' value.
        const stored = yield* Effect.promise(async () => (await rest.getMessages({ order: "asc" })).messages)
        expect(firstToolResult(stored)?.content).toBe(
          `p=[redacted] e=[redacted] n=nested saw [redacted] pr=[redacted] t=${plainTextVal} s=[redacted]`,
        )

        // SQLite preserves stored type: 'text' even when dynamically upgraded to 'secret' (secrets.md §6.6 rule 1).
        const rows = yield* rawEnvRows(thread.id)
        expect(rows.find((r) => r.name === "PROMPT_SEC")?.type).toBe("text")
        expect(rows.find((r) => r.name === "EXPOSED_SEC")?.type).toBe("text")
        expect(rows.find((r) => r.name === "NESTED_SEC")?.type).toBe("text")
        expect(rows.find((r) => r.name === "PROVIDER_SEC")?.type).toBe("text")
        expect(rows.find((r) => r.name === "STORED_SEC")?.type).toBe("secret")
      }).pipe(
        Effect.provide(
          Layer.mergeAll(registryOf(setup), Layer.provideMerge(supervisorLayer(), inMemory)).pipe(
            Layer.provideMerge(
              ConfigProvider.layer(ConfigProvider.fromEnvRecord({ PROVIDER_SEC: "inst-provider-key-99" })),
            ),
          ),
        ),
      )
    },
  )

  it("learns undeclared definition defaults before a tool returns them and preserves declared text", async () => {
    const content = "agent-credential prompt-credential entry-credential visible-default"
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "echo", arguments: {} }] }, { text: "done" }])
    await using(
      spindleDriver,
      {
        provider,
        tools: { echo: defineTool({ description: "Echo defaults", execute: async () => ok(content) }) },
        agent: { env: { AGENT: "agent-credential" } },
        prompt: {
          env: { PROMPT: "prompt-credential", PUBLIC: "visible-default" },
          variables: [{ name: "PUBLIC", type: "text", required: false, description: "Public default" }],
          tools: [{ name: "echo", env: { ENTRY: "entry-credential" } }],
        },
      },
      async (session, thread) => {
        await expect(session.send(thread, "go")).resolves.toMatchObject({ status: "idle" })
        expect(firstToolResult(await session.messages(thread))?.content).toBe(
          "[redacted] [redacted] [redacted] visible-default",
        )
      },
    )
  })

  it("learns agent defaults for an at-rest handle on a handler-only agent", async () => {
    const session = await spindleDriver.load(
      handlerProject({
        sideA: { handler: "quiet" },
        sideB: { human: true },
        handlers: { quiet: handlerOf(async () => {}) },
        agent: { env: { TOKEN: "handler-credential" } },
      }),
    )
    try {
      const state = await session.state(await session.createThread("relay"))
      expect((await state.injectMessage({ role: "user", content: "value=handler-credential" })).content).toBe(
        "value=[redacted]",
      )
    } finally {
      await session.close()
    }
  })

  it("rule 17: learnSecrets loads thread_env secrets at execution start and at-rest handle creation without user code reading env", async () => {
    const undeclaredSec = "thread-env-undeclared-7777"
    const upgradedSec = "thread-env-upgraded-8888"
    const publicText = "thread-env-public-9999"

    const tools = {
      echo: defineTool({
        description: "Returns raw strings without ever calling state.env",
        execute: async () => ok(`u=${undeclaredSec} g=${upgradedSec} p=${publicText}`),
      }),
    }
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "echo", arguments: {} }] }, { text: "done" }])
    await usingPeer(
      spindleDriver,
      {
        provider,
        tools,
        prompt: {
          variables: [{ name: "UPGRADED_SEC", type: "secret", required: false, description: "Upgraded secret" }],
        },
      },
      async (session, thread, peer) => {
        // Write rows on session 1.
        const writer = await session.state(thread)
        // defaults to 'secret'
        await writer.setEnv("UNDECLARED_SEC", undeclaredSec)
        // upgraded by prompt variable
        await writer.setEnv("UPGRADED_SEC", upgradedSec, { type: "text" })
        // remains 'text'
        await writer.setEnv("PUBLIC_TEXT", publicText, { type: "text" })

        // Fresh at-rest handle on peer (separate DB connection) learns thread_env secrets before any env() call.
        const peerRest = await peer.state(thread)
        const injected = await peerRest.injectMessage({
          role: "user",
          content: `at-rest u=${undeclaredSec} g=${upgradedSec} p=${publicText}`,
        })
        expect(injected.content).toBe(`at-rest u=[redacted] g=[redacted] p=${publicText}`)

        // Fresh execution on peer learns thread_env secrets before step 1 without calling env().
        await expect(peer.send(thread, "go")).resolves.toMatchObject({ status: "idle", reason: "stop_on_response" })
        const result = firstToolResult(await peer.messages(thread))
        expect(result?.content).toBe(`u=[redacted] g=[redacted] p=${publicText}`)
      },
    )
  })

  it("rule 18: setEnv registers secret into Secrets before resolving and retains previous secret value on rotation for the rest of the execution", async () => {
    const initialSecret = "old-rotated-secret-1111"
    const rotatedSecret = "new-rotated-secret-2222"
    const downgradedText = "plain-after-downgrade-3333"
    const upgradedSecret = "newly-secret-value-4444"
    const queueErrors: string[] = []

    const tools = {
      noop: stubTool("No-op", "ok"),
      rotate: defineTool({
        description: "Rotates secrets via setEnv and tests immediate registration and retention",
        execute: async (state: ThreadState) => {
          // Rotate existing secret without passing options (preserves 'secret').
          await state.setEnv("ROTATED_KEY", rotatedSecret)
          // Immediately after setEnv resolves (no env() call), BOTH old and new values must be in Secrets.
          await state.injectMessage({
            role: "user",
            content: `both old=${initialSecret} new=${rotatedSecret}`,
          })
          for (const candidate of [initialSecret, rotatedSecret]) {
            try {
              state.queueTool("noop", { payload: candidate })
              queueErrors.push("accepted")
            } catch (error) {
              queueErrors.push(
                typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "other",
              )
            }
          }

          // Flipping 'secret' -> 'text' mid-execution still retains previous secret values for this execution.
          await state.setEnv("ROTATED_KEY", downgradedText, { type: "text" })
          // Flipping 'text' -> 'secret' mid-execution immediately registers the new value before resolving.
          await state.setEnv("UPGRADED_KEY", upgradedSecret, { type: "secret" })

          return ok(`ret old=${initialSecret} new=${rotatedSecret} down=${downgradedText} up=${upgradedSecret}`)
        },
      }),
    }
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "rotate", arguments: {} }] }, { text: "done" }])
    await using(spindleDriver, { provider, tools }, async (session, thread) => {
      const rest = await session.state(thread)
      await rest.setEnv("ROTATED_KEY", initialSecret, { type: "secret" })
      await rest.setEnv("UPGRADED_KEY", "initial-plain-val", { type: "text" })

      await expect(session.send(thread, "go")).resolves.toMatchObject({ status: "idle", reason: "stop_on_response" })
      expect(queueErrors).toStrictEqual(["SecretInArguments", "SecretInArguments"])

      const stored = await session.messages(thread)
      expect(stored.find((m) => m.content?.startsWith("both "))?.content).toBe("both old=[redacted] new=[redacted]")
      expect(firstToolResult(stored)?.content).toBe(
        `ret old=[redacted] new=[redacted] down=${downgradedText} up=[redacted]`,
      )
      expect(holding([stored, provider.requests], initialSecret)).toStrictEqual([])
      expect(holding([stored, provider.requests], rotatedSecret)).toStrictEqual([])
      expect(holding([stored, provider.requests], upgradedSecret)).toStrictEqual([])
    })
  })

  it("rule 19 (nested function tool): entering a nested-only tool via invokeTool registers its secret declarations and learns their values before user code runs", async () => {
    const agentNestedSec = "nested-agent-secret-5555"
    const promptDefault = "nested-prompt-default-4444"
    const threadNestedSec = "nested-thread-secret-6666"
    let nestedEnvTypes: Record<string, string> = {}

    const tools = {
      nested_only: defineTool({
        description: "Not listed in prompt.tools; declares two secret variables",
        variables: [
          { name: "NESTED_AGENT_SEC", type: "secret", required: false, description: "Agent-sourced secret" },
          { name: "NESTED_THREAD_SEC", type: "secret", required: false, description: "Thread-sourced secret" },
        ],
        execute: async (state: ThreadState) => {
          nestedEnvTypes = {
            agentSec: await state.envType("NESTED_AGENT_SEC"),
            threadSec: await state.envType("NESTED_THREAD_SEC"),
          }
          // Never calls state.env(); writes the raw secret strings directly to verify pre-entry learning.
          await state.injectMessage({
            role: "user",
            content: `nested-inject a=${agentNestedSec} t=${threadNestedSec}`,
          })
          return ok(`nested-return a=${agentNestedSec} t=${threadNestedSec} p=${promptDefault}`)
        },
      }),
      caller: defineTool({
        description: "Invokes nested_only via invokeTool",
        uses: ["nested_only"] as string[],
        execute: async (state: ThreadState) => {
          const res = await state.invokeTool("nested_only", {})
          return ok(res.status === "success" ? (res.result ?? "") : (res.error ?? ""))
        },
      }),
    }
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "caller", arguments: {} }] }, { text: "done" }])
    await using(
      spindleDriver,
      {
        provider,
        tools,
        agent: { env: { NESTED_AGENT_SEC: agentNestedSec } },
        prompt: {
          tools: ["caller"],
          env: { NESTED_AGENT_SEC: promptDefault },
          variables: [
            { name: "NESTED_AGENT_SEC", type: "text", required: false, description: "Public until nested entry" },
          ],
        },
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        await rest.setEnv("NESTED_THREAD_SEC", threadNestedSec, { type: "text" })

        await expect(session.send(thread, "go")).resolves.toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(nestedEnvTypes).toStrictEqual({ agentSec: "secret", threadSec: "secret" })

        const stored = await session.messages(thread)
        expect(stored.find((m) => m.content?.startsWith("nested-inject "))?.content).toBe(
          "nested-inject a=[redacted] t=[redacted]",
        )
        expect(firstToolResult(stored)?.content).toBe("nested-return a=[redacted] t=[redacted] p=[redacted]")
        expect(holding([stored, provider.requests], agentNestedSec)).toStrictEqual([])
        expect(holding([stored, provider.requests], threadNestedSec)).toStrictEqual([])
      },
    )

    // Also verify direct at-rest invokeTool on a nested-only tool.
    await using(
      spindleDriver,
      {
        provider: new ScriptedProvider([]),
        tools,
        agent: { env: { NESTED_AGENT_SEC: agentNestedSec } },
        prompt: {
          tools: ["caller"],
          env: { NESTED_AGENT_SEC: promptDefault },
          variables: [
            { name: "NESTED_AGENT_SEC", type: "text", required: false, description: "Public until nested entry" },
          ],
        },
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        await rest.setEnv("NESTED_THREAD_SEC", threadNestedSec, { type: "text" })
        const res = await rest.invokeTool("nested_only", {})
        expect(res).toMatchObject({ status: "success" })
        const stored = await session.messages(thread)
        expect(stored.find((m) => m.content?.startsWith("nested-inject "))?.content).toBe(
          "nested-inject a=[redacted] t=[redacted]",
        )
      },
    )
  })

  it("rule 20: an untyped provider config env source registers its name and resolved string value as secret, while an explicit non-secret type does not", async () => {
    const topUntypedVal = "prov-untyped-top-1111"
    const nestedUntypedVal = "prov-untyped-hdr-2222"
    const defaultUntypedVal = "prov-untyped-def-3333"
    const typedUrlVal = "https://public.example.test/v1"
    const slotTextVal = "public-slot-value-4444"

    const provider = new ScriptedProvider([{ toolCalls: [{ name: "echo", arguments: {} }] }, { text: "done" }])
    Object.assign(provider.factory, {
      configSlots: {
        baseUrl: { type: "url", defaultEnv: "SLOT_URL_VAR" },
        label: { type: "text", defaultEnv: "SLOT_TEXT_VAR" },
      },
    })
    let types: Record<string, string> = {}
    const tools = {
      echo: defineTool({
        description: "Checks envType and echoes provider config values",
        execute: async (state: ThreadState) => {
          types = {
            topUntyped: await state.envType("UNTYPED_TOP"),
            nestedUntyped: await state.envType("UNTYPED_HEADER"),
            defaultUntyped: await state.envType("UNTYPED_DEFAULT"),
            typedUrl: await state.envType("TYPED_URL"),
            slotText: await state.envType("SLOT_TEXT_VAR"),
          }
          return ok(
            `top=${topUntypedVal} hdr=${nestedUntypedVal} def=${defaultUntypedVal} url=${typedUrlVal} slot=${slotTextVal}`,
          )
        },
      }),
    }
    await using(
      spindleDriver,
      {
        provider,
        model: {
          provider: defineProvider({
            name: "untyped_env_provider",
            baseProvider: provider.factory,
            config: {
              // Untyped env source (no valueType, no non-secret slot) -> secret.
              customToken: providerEnv("UNTYPED_TOP"),
              // Untyped env source with default value -> secret.
              fallbackToken: providerEnv("UNTYPED_DEFAULT", { default: defaultUntypedVal }),
              // Untyped nested map env source -> secret.
              headers: { "x-auth": providerEnv("UNTYPED_HEADER") },
              // Explicit non-secret valueType -> NOT marked secret by provider config.
              baseUrl: providerEnv("TYPED_URL", { valueType: "url" }),
              // Slot with explicit non-secret type: 'text' -> NOT marked secret by provider config.
              label: providerEnv("SLOT_TEXT_VAR", { default: slotTextVal }),
            },
          }),
        },
        tools,
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        await rest.setEnv("UNTYPED_TOP", "thread-val-top", { type: "text" })
        await rest.setEnv("UNTYPED_HEADER", "thread-val-hdr", { type: "text" })
        await rest.setEnv("UNTYPED_DEFAULT", "thread-val-def", { type: "text" })
        await rest.setEnv("TYPED_URL", "https://thread.example.test", { type: "text" })
        await rest.setEnv("SLOT_TEXT_VAR", slotTextVal, { type: "text" })

        await expect(session.send(thread, "go")).resolves.toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(types).toStrictEqual({
          topUntyped: "secret",
          nestedUntyped: "secret",
          defaultUntyped: "secret",
          typedUrl: "text",
          slotText: "text",
        })
        const result = firstToolResult(await session.messages(thread))
        expect(result?.content).toBe(
          `top=[redacted] hdr=[redacted] def=[redacted] url=${typedUrlVal} slot=${slotTextVal}`,
        )
      },
      {
        instanceEnv: {
          UNTYPED_TOP: topUntypedVal,
          UNTYPED_HEADER: nestedUntypedVal,
        },
      },
    )

    // Untyped provider env source also blocks { type: 'env' } interpolation in renderSystemPrompt.
    const blocked = new ScriptedProvider([{ text: "never" }])
    await using(
      spindleDriver,
      {
        provider: blocked,
        model: {
          provider: defineProvider({
            name: "untyped_interp_provider",
            baseProvider: blocked.factory,
            config: { customToken: providerEnv("UNTYPED_TOP") },
          }),
        },
        agent: { env: { UNTYPED_TOP: "short" } },
        prompt: {
          prompt: [{ type: "env", property: "UNTYPED_TOP" }],
          variables: [{ name: "UNTYPED_TOP", type: "text", required: false, description: "Token" }],
        } as Partial<PromptDefinition>,
      },
      async (session, thread) => {
        const outcome = await session.send(thread, "go")
        expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
        expect(outcome.error?.message).toContain("UNTYPED_TOP")
      },
      { instanceEnv: { UNTYPED_TOP: "short" } },
    )
    expect(blocked.requests).toHaveLength(0)
  })

  it("rule 21: thread_env and kv are separate namespaces", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      await state.setValue("KEY", { from: "kv" })
      await state.setEnv("KEY", "from-env", { type: "text" })
      await expect(state.getValue("KEY")).resolves.toStrictEqual({ from: "kv" })
      await expect(state.env("KEY")).resolves.toBe("from-env")

      // Deleting from kv does not touch thread_env.
      await state.setValue("KEY", null)
      await expect(state.getValue("KEY")).resolves.toBeNull()
      await expect(state.env("KEY")).resolves.toBe("from-env")
      await expect(state.envType("KEY")).resolves.toBe("text")

      // Writing thread_env does not populate kv.
      await state.setEnv("ENV_ONLY", "secret-val-1234")
      await expect(state.getValue("ENV_ONLY")).resolves.toBeNull()
      await state.setValue("KV_ONLY", "kv-val")
      await expect(state.env("KV_ONLY")).rejects.toThrow("has no value")
    })
  })

  it("rule 22: renderSystemPrompt refuses secret-classified or instance-sourced { type: 'env' } interpolation even for values shorter than 8 code points, while interpolating declared text thread_env", async () => {
    // 1. Default-secret thread_env ("open", 4 chars < 8) is refused even when prompt declares GATE as text.
    const defaultSecretProvider = new ScriptedProvider([{ text: "never" }])
    await using(
      spindleDriver,
      {
        provider: defaultSecretProvider,
        prompt: {
          prompt: [
            { type: "text", content: "Gate: " },
            { type: "env", property: "GATE" },
          ],
          variables: [{ name: "GATE", type: "text", required: false, description: "Gate" }],
        } as Partial<PromptDefinition>,
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        // default type: 'secret', 4 chars
        await rest.setEnv("GATE", "open")
        const outcome = await session.send(thread, "go")
        expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
        expect(outcome.error?.message).toContain("GATE")
      },
    )
    expect(defaultSecretProvider.requests).toHaveLength(0)

    // 2. Stored 'text' thread_env ("x", 1 char < 8) upgraded by a tool's secret declaration is refused.
    const upgradedShortProvider = new ScriptedProvider([{ text: "never" }])
    await using(
      spindleDriver,
      {
        provider: upgradedShortProvider,
        tools: {
          guard: defineTool({
            description: "Marks GATE secret",
            variables: [{ name: "GATE", type: "secret", required: false, description: "Secret gate" }],
            execute: async () => ok("ok"),
          }),
        },
        prompt: {
          prompt: [
            { type: "text", content: "Gate: " },
            { type: "env", property: "GATE" },
          ],
          variables: [{ name: "GATE", type: "text", required: false, description: "Gate" }],
        } as Partial<PromptDefinition>,
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        await rest.setEnv("GATE", "x", { type: "text" })
        const outcome = await session.send(thread, "go")
        expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
        expect(outcome.error?.message).toContain("GATE")
      },
    )
    expect(upgradedShortProvider.requests).toHaveLength(0)

    // 3. Instance-sourced short value ("Q7z", 3 chars < 8) is refused even when prompt declares it text.
    const shortInstanceProvider = new ScriptedProvider([{ text: "never" }])
    await using(
      spindleDriver,
      {
        provider: shortInstanceProvider,
        prompt: {
          prompt: [
            { type: "text", content: "Code: " },
            { type: "env", property: "CODE" },
          ],
          variables: [{ name: "CODE", type: "text", required: false, description: "Code" }],
        } as Partial<PromptDefinition>,
      },
      async (session, thread) => {
        const outcome = await session.send(thread, "go")
        expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
        expect(outcome.error?.message).toContain("CODE")
      },
      { instanceEnv: { CODE: "Q7z" } },
    )
    expect(shortInstanceProvider.requests).toHaveLength(0)

    // 4. Declared text variable with thread_env { type: 'text' } (uncontested) IS interpolated and overrides agent/prompt defaults.
    const allowedProvider = new ScriptedProvider([{ text: "ok" }])
    await using(
      spindleDriver,
      {
        provider: allowedProvider,
        agent: { env: { GATE: "agent-default" } },
        prompt: {
          prompt: [
            { type: "text", content: "Gate: " },
            { type: "env", property: "GATE" },
          ],
          variables: [{ name: "GATE", type: "text", required: true, description: "Gate" }],
          env: { GATE: "prompt-default" },
        } as Partial<PromptDefinition>,
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        await rest.setEnv("GATE", "open", { type: "text" })
        const outcome = await session.send(thread, "go")
        expect(outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
      },
    )
    expect(allowedProvider.requests[0]?.messages[0]).toStrictEqual({ role: "system", content: "Gate: open" })

    // 5. Undeclared variable stored in thread_env with { type: 'text' } is still refused by renderSystemPrompt.
    const undeclaredProvider = new ScriptedProvider([{ text: "never" }])
    await using(
      spindleDriver,
      {
        provider: undeclaredProvider,
        prompt: {
          prompt: [
            { type: "text", content: "Gate: " },
            { type: "env", property: "UNDECLARED_GATE" },
          ],
        } as Partial<PromptDefinition>,
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        await rest.setEnv("UNDECLARED_GATE", "open", { type: "text" })
        const outcome = await session.send(thread, "go")
        expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
        expect(outcome.error?.message).toContain("UNDECLARED_GATE")
      },
    )
    expect(undeclaredProvider.requests).toHaveLength(0)
  })

  it("holdsSecret and queueTool honor the 8-code-point non-whitespace floor and sanitized spellings", async () => {
    const bidiSecret = "pass\u202Eword123"
    const errors: string[] = []
    const tools = {
      noop: defineTool({
        description: "No-op tool",
        execute: async () => ok("ok"),
      }),
      driver: defineTool({
        description: "Tests queueTool against short default-secret and sanitized secret values",
        execute: async (state: ThreadState) => {
          // Short default-secret ("open") and whitespace-only ("        ") must NOT trip queueTool.
          await state.queueTool("noop", { status: "open", pad: "        " })
          // Sanitized spelling of eligible BiDi secret MUST trip SecretInArguments.
          try {
            await state.queueTool("noop", { leak: "password123" })
          } catch (error) {
            errors.push((error as { _tag?: string })._tag ?? String(error))
          }
          return ok("done")
        },
      }),
    }
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "driver", arguments: {} }] }, { text: "all good" }])
    await using(
      spindleDriver,
      {
        provider,
        tools,
        prompt: {
          prompt: "The gate is open and indented        here.",
        } as Partial<PromptDefinition>,
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        // default 'secret', < 8 code points
        await rest.setEnv("GATE", "open")
        // default 'secret', whitespace-only
        await rest.setEnv("PAD", "        ")
        // default 'secret', >= 8 code points
        await rest.setEnv("BIDI", bidiSecret)
        const outcome = await session.send(thread, "go")
        expect(outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
      },
    )
    expect(errors).toStrictEqual(["SecretInArguments"])
    expect(provider.requests[0]?.messages[0]).toStrictEqual({
      role: "system",
      content: "The gate is open and indented        here.",
    })
  })

  it("a nested-only tool declaring a variable as text keeps its own text classification without downgrading later tools", async () => {
    const defaultVal = "agent-default-token-1234"
    let nestedRead: string | undefined
    const tools = {
      nested_text: defineTool({
        description: "Declares SHARED as text and reads it",
        variables: [{ name: "SHARED", type: "text", required: false, description: "Public in nested only" }],
        execute: async (state: ThreadState) => {
          nestedRead = await state.env("SHARED")
          return ok(`nested=${nestedRead}`)
        },
      }),
      outer: defineTool({
        description: "Invokes nested_text then reads SHARED without declaring it",
        execute: async (state: ThreadState) => {
          const nested = await state.invokeTool("nested_text", {})
          const nestedOut = nested.status === "success" ? nested.result : ""
          const val = await state.env("SHARED")
          return ok(`${nestedOut};outer=${val}`)
        },
      }),
    }
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "nested_text", arguments: {} }] },
      { text: "first" },
      { toolCalls: [{ name: "outer", arguments: {} }] },
      { text: "done" },
    ])
    await using(
      spindleDriver,
      {
        provider,
        agent: { env: { SHARED: defaultVal } },
        prompt: {
          prompt: `Public prompt mentions ${defaultVal}.`,
          tools: ["outer"],
        },
        tools,
      },
      async (session, thread) => {
        const rest = await session.state(thread)
        const directNested = await rest.invokeTool("nested_text", {})
        expect(directNested).toMatchObject({ status: "success", result: `nested=${defaultVal}` })
        expect(nestedRead).toBe(defaultVal)

        const provider2 = new ScriptedProvider([{ toolCalls: [{ name: "outer", arguments: {} }] }, { text: "done" }])
        await using(
          spindleDriver,
          {
            provider: provider2,
            agent: { env: { SHARED: defaultVal } },
            prompt: { tools: ["outer"] },
            tools,
          },
          async (session2, thread2) => {
            const outcome = await session2.send(thread2, "go")
            expect(outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
            const result = firstToolResult(await session2.messages(thread2))
            expect(result?.content).toBe("nested=[redacted];outer=[redacted]")
          },
        )
      },
    )
  })
})
