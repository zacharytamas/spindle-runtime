import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt } from "@standardagents/spec"
import type { AgentDefinition } from "@standardagents/spec"
import { Console, Effect, Fiber, Layer, Logger } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { gate } from "#conformance/scenarios/harness.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { childHandle, createChild, row, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

// GPT-6.2 Astra's recheck of the narrowed build at abbe7ec. Each test fails at that commit.

// The tree setup with the asker agent's field supplied by an accessor, as a project's own module may define it.
const askerWith = (
  base: ReturnType<typeof treeSetup>,
  field: "sideA" | "env",
  get: (asker: AgentDefinition) => unknown,
) =>
  (base.setup.agents ?? []).map((agent) => {
    if (agent.name !== "asker") {
      return agent
    }
    const copy = defineAgent({ ...agent })
    Object.defineProperty(copy, field, { enumerable: true, get: () => get(agent) })
    return copy
  })

it.effect("regression 2 rule C18 a relayed env read returns the public default the child's own read returns", () => {
  const base = treeSetup()
  const agents = askerWith(base, "env", () => ({ RECHECK_CITY: "Detroit" }))
  const prompts = (base.setup.prompts ?? []).map((prompt) =>
    prompt.name === "asker"
      ? definePrompt({
          ...prompt,
          variables: [{ name: "RECHECK_CITY", type: "text", required: false, description: "City" }],
        })
      : prompt,
  )
  return Effect.gen(function* () {
    const root = yield* createThread("assistant")
    const child = yield* seedChild(root.id)
    const state = yield* stateAtRest(root.id)
    const own = yield* stateAtRest(child.id)
    const reads = yield* Effect.promise(async () => {
      const handle = await childHandle(state, child.id)
      return [await own.env("RECHECK_CITY"), await handle.env("RECHECK_CITY")]
    })
    expect(reads).toStrictEqual(["Detroit", "Detroit"])
  }).pipe(Effect.provide(makeLayer({ ...base.setup, agents, prompts })))
})

it.effect("finding 3 rule C18 a getter-supplied side with a missing tool keeps its prompt's declared secrets", () => {
  const base = treeSetup()
  const agents = askerWith(base, "sideA", (asker) => asker.sideA)
  const prompts = (base.setup.prompts ?? []).map((prompt) =>
    prompt.name === "asker"
      ? definePrompt({
          ...prompt,
          tools: ["retired_tool"],
          variables: [{ name: "CITY", type: "secret", required: false, description: "City" }],
        })
      : prompt,
  )
  return Effect.gen(function* () {
    const root = yield* createThread("assistant")
    const child = yield* seedChild(root.id)
    yield* ThreadStore.use((store) => store.setEnv(child.id, "CITY", "example city", "text", external))
    const state = yield* stateAtRest(root.id)
    const handle = yield* Effect.promise(() => childHandle(state, child.id))
    expect(yield* Effect.promise(() => handle.envType("CITY"))).toBe("secret")
  }).pipe(Effect.provide(makeLayer({ ...base.setup, agents, prompts })))
})

it.effect("regression 3 rule C1 a schema loaded through a handle keeps its description in z.toJSONSchema", () => {
  const base = treeSetup()
  const registered = z.object({ topic: z.string().describe("A topic") }).describe("A research request")
  const prompts = (base.setup.prompts ?? []).map((prompt) =>
    prompt.name === "researcher" ? definePrompt({ ...prompt, requiredSchema: registered }) : prompt,
  )
  return Effect.gen(function* () {
    const root = yield* createThread("assistant")
    const child = yield* seedChild(root.id)
    const state = yield* stateAtRest(root.id)
    const loaded = yield* Effect.promise(async () =>
      (await childHandle(state, child.id)).loadPrompt<{ requiredSchema: z.ZodType }>("researcher"),
    )
    expect(z.toJSONSchema(loaded.requiredSchema)).toStrictEqual(z.toJSONSchema(registered))
    expect(z.toJSONSchema(loaded.requiredSchema)).toMatchObject({ description: "A research request" })
  }).pipe(Effect.provide(makeLayer({ ...base.setup, prompts })))
})

// Holds the database connection in another transaction until its release runs, as ordinary contention does.
const holdConnection = Effect.gen(function* () {
  const sql = yield* SqlClient
  const held = gate()
  const release = gate()
  const fiber = yield* Effect.forkChild(
    sql.withTransaction(
      Effect.promise(async () => {
        held.release()
        await release.opened
      }),
    ),
  )
  yield* Effect.promise(() => held.opened)
  return { release: Effect.andThen(Effect.sync(release.release), Fiber.join(fiber)) }
})

const asyncRunSync = "An asynchronous Effect was executed with Effect.runSync"

it.effect(
  "regression 1 rule C14 a child's initialization hook awaiting a relayed read waits out a held connection",
  () => {
    const prepared = gate()
    const tryRead = gate()
    const issued = gate()
    const read = defineHook({
      id: "read_language",
      hook: "after_thread_created",
      execute: async (state) => {
        const parent = await state.getParentThread()
        if (!parent) {
          return
        }
        prepared.release()
        await tryRead.opened
        const value = parent.getValue("language")
        issued.release()
        await value
      },
    })
    const base = treeSetup()
    const agents = (base.setup.agents ?? []).map((agent) =>
      agent.name === "asker" ? defineAgent({ ...agent, hooks: ["read_language"] }) : agent,
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const root = yield* stateAtRest(id)
      yield* Effect.promise(() => root.setValue("language", "English"))
      const ref = yield* createChild(id, "asker")
      yield* Effect.promise(() => prepared.opened)
      const { release } = yield* holdConnection
      tryRead.release()
      yield* Effect.promise(() => issued.opened)
      yield* release
      yield* settled(ref)
      const child = yield* row(ref)
      const sql = yield* SqlClient
      expect({
        initialized: child?.initialized_at !== null,
        failed: child?.start_failed_at,
        queued: yield* sql`SELECT seq FROM queue WHERE thread_id = ${ref}`,
      }).toStrictEqual({ initialized: true, failed: null, queued: [] })
    }).pipe(Effect.provide(makeLayer({ ...base.setup, agents, hooks: [read] })))
  },
)

it.effect(
  "regression 1 rule C14 no member of a relayed handle runs its gate synchronously while the connection is held",
  () =>
    Effect.gen(function* () {
      const root = yield* createThread("assistant")
      const child = yield* seedChild(root.id)
      const state = yield* stateAtRest(root.id)
      const handle = yield* Effect.promise(() => childHandle(state, child.id))
      const { release } = yield* holdConnection
      // Each member called with no arguments, so each answers after its gate with its own refusal, or with a value.
      // children is left out: after its gate, its first read of the registry is itself synchronous, on every handle.
      const outcomes: Promise<[string, string]>[] = []
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(handle))) {
        if (key === "children") {
          continue
        }
        const settle = (call: () => unknown) => {
          try {
            return Promise.resolve(call()).then(
              () => [key, "answered"] as [string, string],
              (error: Error) => [key, error.message] as [string, string],
            )
          } catch (error) {
            return Promise.resolve([key, (error as Error).message] as [string, string])
          }
        }
        if (descriptor.get) {
          outcomes.push(settle(() => Reflect.get(handle, key)))
        } else if (typeof descriptor.value === "function") {
          outcomes.push(settle(() => Reflect.apply(descriptor.value, handle, [])))
        }
      }
      yield* release
      const answers = yield* Effect.promise(() => Promise.all(outcomes))
      expect(answers.length).toBeGreaterThan(30)
      expect(answers.filter(([, message]) => message === asyncRunSync)).toStrictEqual([])
    }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect(
  "finding 9 rule C2 a run's warnings reach the console of the command whose settings its claim selected",
  () => {
    const target = "routing sample"
    const report = defineHook({
      id: "report_sample",
      hook: "after_create_message",
      execute: async (_state, message) => {
        if (message.content === target) {
          throw new Error("sample formatting issue")
        }
      },
    })
    const warnings: string[] = []
    // Effect's own console logger, which writes to the console of the fiber that logs.
    const routed = Logger.layer([Logger.withConsoleLog(Logger.formatSimple)])
    const consoleOf = (name: string): Console.Console =>
      Object.assign(Object.create(console), {
        log: (...args: readonly unknown[]) => {
          if (args.some((arg) => String(arg).includes("Hook report_sample"))) {
            warnings.push(name)
          }
        },
      })
    const as = (name: string) => Effect.provideService(Console.Console, consoleOf(name))
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const retained = yield* stateAtRest(id).pipe(as("older command"))
      yield* ThreadSupervisor.use((supervisor) => supervisor.send(id, "replace settings")).pipe(as("current command"))
      yield* Effect.promise(() => retained.queueMessage({ role: "user", content: target }))
      yield* settled(id)
      // Server rule 23: the console stays the claiming process's. The retained handle's admission claims the run.
      expect(warnings).toStrictEqual(["older command"])
    }).pipe(
      as("supervisor default"),
      Effect.provide(
        Layer.merge(routed, treeSetup({}, { hooks: [report], agent: { hooks: ["report_sample"] } }).layer),
      ),
    )
  },
)

it.effect(
  "finding 10 rule C9 a relayed message's metadata getter fails only as a redacted ValueNotJson at either depth",
  () => {
    const secret = "metadata-secret-1010"
    let reads = 0
    const faulty = {
      get field() {
        reads += 1
        throw new Error(`metadata read failed near ${secret}`)
      },
    }
    return Effect.gen(function* () {
      const root = yield* createThread("assistant")
      const child = yield* seedChild(root.id)
      const thread = yield* ThreadStore.use((store) => store.getThread(root.id))
      const control = (yield* ThreadSupervisor).control(root.id)
      const { state } = yield* atRest(thread, control, { learn: false, secrets: new Set([secret]) })
      const handle = yield* Effect.promise(() => childHandle(state, child.id))
      const errors = yield* Effect.promise(() =>
        Promise.all(
          [{ nested: faulty }, faulty].map((metadata) =>
            handle.queueMessage({ role: "user", content: "sample", metadata }).then(
              () => ({ _tag: "written" }),
              (error: { _tag?: string; message: string; path?: string; found?: string }) => error,
            ),
          ),
        ),
      )
      expect(errors.map((error) => error._tag)).toStrictEqual(["ValueNotJson", "ValueNotJson"])
      expect(errors.filter((error) => JSON.stringify([`${error}`, error]).includes(secret))).toStrictEqual([])
      expect(reads).toBe(2)
    }).pipe(Effect.provide(treeSetup().layer))
  },
)

it.effect(
  "finding 10 rule C9 a relayed message whose own field is a throwing getter fails only as a redacted ValueNotJson",
  () => {
    const secret = "field-secret-1012"
    const throwing = (field: string) =>
      Object.defineProperty({ role: "user", content: "sample" }, field, {
        enumerable: true,
        get: () => {
          throw new Error(`${field} read failed near ${secret}`)
        },
      })
    return Effect.gen(function* () {
      const root = yield* createThread("assistant")
      const child = yield* seedChild(root.id)
      const thread = yield* ThreadStore.use((store) => store.getThread(root.id))
      const control = (yield* ThreadSupervisor).control(root.id)
      const { state } = yield* atRest(thread, control, { learn: false, secrets: new Set([secret]) })
      const handle = yield* Effect.promise(() => childHandle(state, child.id))
      const errors = yield* Effect.promise(() =>
        Promise.all(
          ["metadata", "content", "role"].map((field) =>
            handle.queueMessage(throwing(field) as never).then(
              () => ({ _tag: "written" }),
              (error: { _tag?: string }) => error,
            ),
          ),
        ),
      )
      expect(errors.map((error) => error._tag)).toStrictEqual(["ValueNotJson", "ValueNotJson", "ValueNotJson"])
      expect(errors.filter((error) => JSON.stringify([`${error}`, error]).includes(secret))).toStrictEqual([])
    }).pipe(Effect.provide(treeSetup().layer))
  },
)

it.effect(
  "finding 11 rule 17 a create redacts its stored fields with a value learned while it waited for the connection",
  () => {
    const secret = "late-secret-1111"
    const validating = gate()
    const finishValidation = gate()
    const base = treeSetup(
      {},
      {
        side: {
          subagents: [{ agent: "researcher", initUserMessageProperty: "topic", description: `About ${secret}` }],
        },
      },
    )
    const prompts = (base.setup.prompts ?? []).map((prompt) =>
      prompt.name === "researcher"
        ? definePrompt({
            ...prompt,
            requiredSchema: z.object({ topic: z.string() }).superRefine(async () => {
              validating.release()
              await finishValidation.opened
            }),
          })
        : prompt,
    )
    const agents = (base.setup.agents ?? []).map((agent) =>
      agent.name === "researcher" ? defineAgent({ ...agent, title: `Researcher for ${secret}` }) : agent,
    )
    return Effect.gen(function* () {
      const root = yield* createThread("assistant")
      const secrets = new Set<string>()
      const control = (yield* ThreadSupervisor).control(root.id)
      const { state } = yield* atRest(root, control, { learn: false, secrets })
      const create = yield* Effect.forkChild(
        Effect.promise(() =>
          state.invokeTool("subagent_create", {
            agent: "researcher",
            name: "case",
            arguments: { topic: `tides ${secret}` },
          }),
        ),
      )
      yield* Effect.promise(() => validating.opened)
      const { release } = yield* holdConnection
      finishValidation.release()
      // The create runs up to the connection it waits for, and then the parent learns the value.
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)))
      secrets.add(secret)
      yield* release
      const result = yield* Fiber.join(create)
      expect(result, result.error).toMatchObject({ status: "success" })
      const reference = String(JSON.parse(result.result ?? "null").reference)
      yield* settled(reference)
      const sql = yield* SqlClient
      const stored = yield* sql`SELECT s.title, s.description, t.creation_arguments FROM subagents s
      JOIN threads t ON t.id = s.reference WHERE s.reference = ${reference}`
      const first = (yield* storedMessages(reference)).messages.find((message) => message.role === "user")
      expect({ stored, first: first?.content }).toEqual({
        stored: [
          {
            title: "Researcher for [redacted]",
            description: "About [redacted]",
            creation_arguments: JSON.stringify({ topic: "tides [redacted]" }),
          },
        ],
        first: "tides [redacted]",
      })
    }).pipe(Effect.provide(makeLayer({ ...base.setup, prompts, agents })))
  },
)

// A synchronous member's throw, read outside the Effect generator.
const thrownBy = (call: () => unknown): unknown => {
  try {
    call()
    return undefined
  } catch (error) {
    return error
  }
}

it.effect("rule C9 a queueTool that throws while another transaction holds the connection queues nothing", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const { id } = yield* createThread("assistant")
    const state = yield* stateAtRest(id)
    // The worker deletes an entry it takes, so count inserts that committed instead of reading the queue.
    yield* sql`CREATE TEMP TABLE queued(seq INTEGER)`
    yield* sql`CREATE TEMP TRIGGER count_queued AFTER INSERT ON queue BEGIN INSERT INTO queued VALUES (NEW.seq); END`
    const { release } = yield* holdConnection
    const thrown = thrownBy(() => state.queueTool("subagents", {}))
    yield* release
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(thrown).toMatchObject({ message: asyncRunSync })
    expect(yield* sql`SELECT seq FROM queued`).toStrictEqual([])
  }).pipe(Effect.provide(treeSetup().layer)),
)
