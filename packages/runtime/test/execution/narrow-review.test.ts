import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt, defineTool } from "@standardagents/spec"
import { Array as Arr, Effect, Fiber, Layer, Logger, Result, Scheduler } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { z } from "zod"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { cross } from "#runtime/execution/authority.ts"
import type { ExecutionEvent } from "#runtime/execution/step.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import {
  childHandle,
  claimsOf,
  createChild,
  heldSend,
  rejecting,
  seedChild,
  selecting,
  settled,
  treeSetup,
} from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

// GPT-6.2 Astra's review of the narrowed build at 55e9aa9, findings 1 to 14. Each test fails at that commit.

// A state at rest whose live secret set is the one given, so a test can stand in for code that learns a value.
const stateWith = (threadId: string, secrets: Set<string>) =>
  Effect.gen(function* () {
    const thread = yield* ThreadStore.use((store) => store.getThread(threadId))
    const control = (yield* ThreadSupervisor).control(threadId)
    return (yield* atRest(thread, control, { learn: false, secrets })).state
  })

const outcome = (write: () => Promise<unknown>) =>
  write().then(
    () => "written",
    (error: { _tag?: string; message?: string }) => `${error._tag}: ${error.message}`,
  )

// Runs the effect, and learns the value into the set when the store starts recovery, after the admission began and
// before its queue transaction.
const learnAtRecovery = (secrets: Set<string>, value: string) =>
  Effect.provideService(Statement.CurrentTransformer, (statement: Statement.Statement<unknown>) =>
    Effect.sync(() => {
      if (statement.compile()[0].includes("LEFT JOIN holders h")) {
        secrets.add(value)
      }
      return statement
    }),
  )

it.effect("finding 1 rule C9 a relayed admission applies the source's live set as it is at the queue commit", () => {
  const secret = "late-secret-1101"
  const late = "late-tool-secret-1102"
  return Effect.gen(function* () {
    const threads = yield* ThreadStore
    const root = yield* threads.createThread({ agentId: "assistant" })
    const child = yield* seedChild(root.id)
    const supervisor = yield* ThreadSupervisor
    const secrets = new Set<string>()
    const relayed = supervisor
      .control(child.id)
      .relayed(yield* cross({ threadId: root.id, origin: external, secrets, names: new Set<string>() }, child))
    // A stop withdraws the wake claim, so the entry stays in the queue for the test to read.
    yield* supervisor.stopAll
    yield* relayed.queueMessage({ role: "user", content: `holds ${secret}` }).pipe(learnAtRecovery(secrets, secret))
    const tool = { qualifiedName: "send", kind: "tool" } as const
    const refused = yield* Effect.result(
      relayed.queueTool(tool, { note: `holds ${late}` }).pipe(learnAtRecovery(secrets, late)),
    )
    expect(Result.isFailure(refused) && refused.failure._tag).toBe("SecretInArguments")
    const sql = yield* SqlClient
    const payloads = yield* sql<{ payload: string }>`SELECT payload FROM queue WHERE thread_id = ${child.id}`
    expect(payloads.map((row) => JSON.parse(row.payload).content)).toStrictEqual(["holds [redacted]"])
  }).pipe(Effect.provide(treeSetup().layer))
})

it.effect("finding 1 rule C17 a relayed setValue checks the live set as it is at the write", () => {
  const secret = "late-kv-secret-1103"
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const secrets = new Set<string>()
    let encoded = false
    // Another callback learns the value after the write encoded it and before the write's transaction stores it. A
    // handle runs with the services it was made with, so the transformer is provided where the state is made.
    const learnInWrite = (statement: Statement.Statement<unknown>) =>
      Effect.sync(() => {
        if (encoded && statement.compile()[0].includes("SELECT run_state")) {
          secrets.add(secret)
        }
        return statement
      })
    const root = yield* stateWith(id, secrets).pipe(Effect.provideService(Statement.CurrentTransformer, learnInWrite))
    const value = {
      get note() {
        encoded = true
        return `holds ${secret}`
      },
    }
    const written = yield* Effect.promise(async () => {
      const child = await childHandle(root, ref)
      return outcome(() => child.setValue("late", value))
    })
    expect(written.split(":")[0]).toBe("SecretInValue")
    const sql = yield* SqlClient
    expect(yield* sql`SELECT key FROM kv WHERE thread_id = ${ref}`).toStrictEqual([])
  }).pipe(Effect.provide(treeSetup().layer))
})

it.effect("finding 2 rule C17 a relayed setValue checks its key after encoding runs the value's getters", () => {
  const stored = "kv-key-secret-2201"
  const unencodable = "kv-key-secret-2202"
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const secrets = new Set<string>()
    const root = yield* stateWith(id, secrets)
    // A getter that teaches the caller's live set the key while the value is encoded.
    const learning = (key: string, value: unknown) => ({
      get note() {
        secrets.add(key)
        return value
      },
    })
    const outcomes = yield* Effect.promise(async () => {
      const child = await childHandle(root, ref)
      return [
        await outcome(() => child.setValue(stored, learning(stored, "plain"))),
        await outcome(() => child.setValue(unencodable, learning(unencodable, 1n))),
      ]
    })
    expect(outcomes.map((text) => text.split(":")[0])).toStrictEqual(["SecretInValue", "SecretInValue"])
    expect(outcomes.filter((text) => text.includes(stored) || text.includes(unencodable))).toStrictEqual([])
    const sql = yield* SqlClient
    expect(yield* sql`SELECT key FROM kv WHERE thread_id = ${ref}`).toStrictEqual([])
  }).pipe(Effect.provide(treeSetup().layer))
})

it.effect(
  "finding 10 rule C9 an admission's encoding error prints no value of the live set in its path or finding",
  () => {
    const secret = "diagnostic-secret-1010"
    const send = defineTool({ description: "Send a note", execute: async () => ok("sent") })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateWith(id, new Set([secret]))
      const throwing = {
        get field() {
          throw new Error(`reading failed near ${secret}`)
        },
      }
      const outcomes = yield* Effect.promise(async () => [
        await outcome(() => state.queueMessage({ role: "user", content: "note", metadata: { [secret]: 1n } })),
        await outcome(() => state.queueMessage({ role: "user", content: "note", metadata: { nested: throwing } })),
        await outcome(async () => state.queueTool("send", { [secret]: 1n })),
        await outcome(async () => state.queueTool("send", { nested: throwing })),
      ])
      expect(outcomes.map((text) => text.split(":")[0])).toStrictEqual(Arr.replicate("ValueNotJson", 4))
      expect(outcomes.filter((text) => text.includes(secret))).toStrictEqual([])
    }).pipe(Effect.provide(treeSetup({}, { tools: { send } }).layer))
  },
)

// A scheduler that lets the fiber run until pauseWhen first holds at a yield point, then holds every task of the fiber
// until the test releases it, so the test can act between two steps of one supervisor operation.
const pausing = (pauseWhen: () => boolean) => {
  const cut = gate()
  const release = gate()
  let paused = false
  const scheduler: Scheduler.Scheduler = {
    executionMode: "async",
    shouldYield: () => {
      if (paused || !pauseWhen()) {
        return false
      }
      paused = true
      cut.release()
      return true
    },
    makeDispatcher: () => ({
      scheduleTask: (task) => {
        if (paused) {
          void release.opened.then(task)
        } else {
          queueMicrotask(task)
        }
      },
      flush: () => {},
    }),
  }
  return { scheduler, cut, release: release.release }
}

const observing = (seen: string[], name: string, content: string) => ({
  observe: (event: ExecutionEvent) =>
    Effect.sync(() => {
      if (event.type === "message" && event.message.content?.endsWith(content)) {
        seen.push(name)
      }
    }),
})

// Server rule 23: a tree's settings are its root's stored ones. Each send here names its own retries, and a claim's
// record of what it selected names the send whose settings it reports with.
it.effect("finding 7 rule C3 sibling sends install their tree's settings in commit order", () => {
  const picked: (readonly [string, unknown])[] = []
  const marker = rejecting("final marker")
  return Effect.gen(function* () {
    const sql = yield* SqlClient
    const supervisor = yield* ThreadSupervisor
    const root = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
    const sibling = yield* seedChild(root.id)
    yield* sql`UPDATE threads SET initialized_at = 1 WHERE id = ${sibling.id}`
    const address = yield* stateAtRest(root.id)
    // Send A pauses at its first yield point after its queue row commits, and send B commits after it.
    const services = yield* Effect.context<never>()
    const rows = sql`SELECT seq FROM queue WHERE thread_id = ${root.id}`
    const pause = pausing(() => Effect.runSyncWith(services)(rows).length > 0)
    const sendA = supervisor.send(root.id, "A", { retries: 1 })
    const a = yield* Effect.forkChild(sendA.pipe(Effect.provideService(Scheduler.Scheduler, pause.scheduler)))
    yield* Effect.promise(() => pause.cut.opened)
    yield* supervisor.send(sibling.id, "B", { retries: 3 }).pipe(Effect.ensuring(Effect.sync(pause.release)))
    yield* Fiber.join(a)
    yield* Effect.promise(() => address.queueMessage({ role: "user", content: "final marker" }))
    yield* settled(root.id)
    // Fix round 1, item 12: the claim's run retried as the newer send's settings allow.
    expect({ claim: claimsOf(picked, root.id).at(-1), requests: marker.requests() }).toStrictEqual({
      claim: [root.id, 3],
      requests: 4,
    })
  }).pipe(Effect.provide(selecting(treeSetup({ byModel: { lead: marker } }).setup, picked)))
})

it.effect("finding 7 rule C2 a wake reports with the tree's settings as they are at its claim", () => {
  const picked: (readonly [string, unknown])[] = []
  const marker = rejecting("wake marker")
  return Effect.gen(function* () {
    const sql = yield* SqlClient
    const supervisor = yield* ThreadSupervisor
    const root = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
    const child = yield* seedChild(root.id)
    yield* sql`UPDATE threads SET initialized_at = 1 WHERE id = ${child.id}`
    yield* supervisor.send(root.id, "old", { retries: 1 })
    yield* sql`INSERT INTO queue (thread_id, kind, payload, queued_at, wake)
      VALUES (${child.id}, 'message', '{"role":"user","content":"wake marker"}', 0, 1)`
    // The wake pauses after it reads the child's label and before its claim, and a newer send installs meanwhile.
    let labelled = false
    const pause = pausing(() => labelled)
    const noticeLabel = (statement: Statement.Statement<unknown>) =>
      Effect.sync(() => {
        if (statement.compile()[0].includes("FROM subagents s JOIN threads t")) {
          labelled = true
        }
        return statement
      })
    const wake = yield* Effect.forkChild(
      supervisor
        .control(child.id)
        .wake.pipe(
          Effect.provideService(Statement.CurrentTransformer, noticeLabel),
          Effect.provideService(Scheduler.Scheduler, pause.scheduler),
        ),
    )
    yield* Effect.promise(() => pause.cut.opened)
    expect((yield* ThreadStore.use((store) => store.getThread(child.id))).status.state).not.toBe("running")
    yield* supervisor.send(root.id, "new", { retries: 3 }).pipe(Effect.ensuring(Effect.sync(pause.release)))
    yield* Fiber.join(wake)
    yield* settled(child.id)
    // Fix round 1, item 12: the woken run retried as the newer send's settings allow.
    expect({ claims: claimsOf(picked, child.id), requests: marker.requests() }).toStrictEqual({
      claims: [[child.id, 3]],
      requests: 4,
    })
  }).pipe(Effect.provide(selecting(treeSetup({ byModel: { asker: marker } }).setup, picked)))
})

it.effect("finding 8 rule C2 a waiting sender reclaims with its tree's current settings", () => {
  const firstReached = gate()
  const waiting = gate()
  const resume = gate()
  const picked: (readonly [string, unknown])[] = []
  // The first message's run stops at its boundary once the test lets it, so the second send waits and then reclaims.
  const pause = defineHook({
    id: "pause",
    hook: "after_create_message",
    execute: async (state, message) => {
      if (message.content !== "first message") {
        return
      }
      firstReached.release()
      await resume.opened
      state.execution?.stop()
    },
  })
  const marker = rejecting("waiting message")
  const base = treeSetup({ byModel: { lead: marker } }, { hooks: [pause], agent: { hooks: ["pause"] } })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const sibling = yield* seedChild(id)
    const supervisor = yield* ThreadSupervisor
    const first = yield* Effect.forkChild(supervisor.send(id, "first message"))
    yield* Effect.promise(() => firstReached.opened)
    const older = { retries: 1, onWaiting: () => Effect.sync(waiting.release) }
    const second = yield* Effect.forkChild(supervisor.send(id, "waiting message", older))
    yield* Effect.promise(() => waiting.opened)
    yield* supervisor.send(sibling.id, "replace settings", { retries: 3 })
    resume.release()
    yield* Fiber.join(first)
    yield* Fiber.join(second)
    // Fix round 1, item 12: the reclaim's run retried as the newest send's settings allow.
    expect({ claim: claimsOf(picked, id).at(-1), requests: marker.requests() }).toStrictEqual({
      claim: [id, 3],
      requests: 4,
    })
  }).pipe(Effect.ensuring(Effect.sync(resume.release)), Effect.provide(selecting(base.setup, picked)))
})

// A logger layer that records each formatted line under the name of the command it stands for.
const recording = (lines: [string, string][], name: string) =>
  Logger.layer([Logger.make((entry) => lines.push([name, Logger.formatSimple.log(entry)]))])

// Server rule 23: loggers stay the claiming process's. The retained handle's admission claims the run, so its warnings
// go to that call's logger, and the later send's observer does not follow its tree.
it.effect("finding 9 rule C2 a run's warnings go to the logger of the settings its claim selected", () => {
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
  const lines: [string, string][] = []
  const seen: string[] = []
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const retained = yield* stateAtRest(id).pipe(Effect.provide(recording(lines, "older command")))
    yield* ThreadSupervisor.use((supervisor) =>
      supervisor.send(id, "replace settings", observing(seen, "current command", target)),
    ).pipe(Effect.provide(recording(lines, "current command")))
    yield* Effect.promise(() => retained.queueMessage({ role: "user", content: target }))
    yield* settled(id)
    const warnings = lines.filter(([, line]) => line.includes("Hook report_sample")).map(([name]) => name)
    expect({ warnings, seen }).toStrictEqual({ warnings: ["older command"], seen: [] })
  }).pipe(
    Effect.provide(
      Layer.merge(
        treeSetup({}, { hooks: [report], agent: { hooks: ["report_sample"] } }).layer,
        recording(lines, "supervisor default"),
      ),
    ),
  )
})

it.effect("finding 9 rule C3 a throwing onAdmitted is logged with no value of the send's printing set", () => {
  const secret = "admitted-secret-9902"
  const lines: [string, string][] = []
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    yield* ThreadSupervisor.use((supervisor) =>
      supervisor.send(id, "ordinary message", {
        secrets: new Set([secret]),
        onAdmitted: () => {
          throw new Error(`callback failed near ${secret}`)
        },
      }),
    )
    const logged = lines.filter(([, line]) => line.includes("onAdmitted"))
    expect(logged).toHaveLength(1)
    expect(logged.filter(([, line]) => line.includes(secret))).toStrictEqual([])
  }).pipe(Effect.provide(Layer.merge(treeSetup().layer, recording(lines, "command"))))
})

it.effect(
  "finding 6 rules C14 and C36 a relayed read passes the store gate before its arguments and a write takes them first",
  () => {
    let gates = 0
    const counted = Effect.updateService(RunStore, (store) => ({
      ...store,
      readGate: (threadId: string, origin: WriteOrigin) =>
        Effect.andThen(
          Effect.sync(() => {
            gates += 1
          }),
          store.readGate(threadId, origin),
        ),
    }))
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const root = yield* stateAtRest(id)
      const child = yield* Effect.promise(() => childHandle(root, ref))
      const gated = (call: () => unknown) => {
        const before = gates
        call()
        return gates > before
      }
      const lists = {
        getAgentNames: gated(() => child.getAgentNames()),
        getModelNames: gated(() => child.getModelNames()),
        getPromptNames: gated(() => child.getPromptNames()),
        emit: gated(() => child.emit("progress", {})),
      }
      // The gate count each argument getter sees when the method reads it.
      const atRead: Record<string, boolean> = {}
      let gatedAfterTaking = false
      yield* Effect.promise(async () => {
        let before = gates
        await child.getMessages({
          get limit() {
            atRead.getMessages = gates > before
            return 1
          },
        })
        before = gates
        await child.queueMessage({
          role: "user",
          get content() {
            atRead.queueMessage = gates > before
            return "ordinary text"
          },
        })
        gatedAfterTaking = gates > before
      })
      yield* settled(ref)
      expect({ lists, atRead, gatedAfterTaking }).toStrictEqual({
        lists: { getAgentNames: true, getModelNames: true, getPromptNames: true, emit: true },
        // Rule C36: queueMessage takes its arguments after the chain check this process knows and before the gate.
        atRead: { getMessages: true, queueMessage: false },
        // Fix round 1: it then passes the gate, so a member without its gate fails here.
        gatedAfterTaking: true,
      })
    }).pipe(counted, Effect.provide(treeSetup().layer))
  },
)

it.effect("finding 6 rule C16 a repeat terminate through a relayed control checks its chain before it answers", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const own = yield* stateAtRest(ref)
    yield* Effect.promise(() => own.terminate())
    const target = yield* ThreadStore.use((store) => store.getThread(ref))
    const control = (yield* ThreadSupervisor).control(ref)
    const relayed = (expired: boolean) =>
      Effect.map(
        cross(
          {
            threadId: id,
            origin: { kind: "handle", flowId: null, terminated: null, expired: () => expired },
            secrets: new Set(),
            names: new Set(),
          },
          target,
        ),
        (authority) => control.relayed(authority),
      )
    const ended = yield* Effect.result((yield* relayed(true)).terminate)
    expect(Result.isFailure(ended) && ended.failure._tag).toBe("HandleExpired")
    // A handle whose chain holds still gets the stored timestamp, and nothing is written.
    expect(yield* (yield* relayed(false)).terminate).toBe(own.terminated)
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("finding 13 rule C14 a retained relayed handle reads its target's current agent and termination", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const root = yield* stateAtRest(id)
    const retained = yield* Effect.promise(() => childHandle(root, ref))
    // A handoff's commit, which is what changes a thread's agent. A queued runAgent changes only the run's agent.
    yield* ThreadStore.use((store) => store.setAgent(ref, "notes", {}, external, null))
    const other = yield* Effect.promise(() => childHandle(root, ref))
    expect(other.agentId).toBe("notes")
    yield* Effect.promise(() => other.terminate())
    expect({ agentId: retained.agentId, terminated: retained.terminated }).toStrictEqual({
      agentId: "notes",
      terminated: other.terminated,
    })
    expect(other.terminated).toStrictEqual(expect.any(Number))
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("finding 3 rule C18 a tool that no longer resolves leaves its prompt's declared secrets classified", () => {
  const base = treeSetup()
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
    const root = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
    const child = yield* seedChild(root.id)
    yield* ThreadStore.use((store) => store.setEnv(child.id, "CITY", "example city", "text", external))
    const secrets = new Set<string>()
    const state = yield* stateWith(root.id, secrets)
    const handle = yield* Effect.promise(() => childHandle(state, child.id))
    expect(yield* Effect.promise(() => handle.envType("CITY"))).toBe("secret")
    expect(secrets.has("example city")).toBe(true)
  }).pipe(Effect.provide(makeLayer({ ...base.setup, prompts })))
})

it.effect(
  "finding 4 rule C6 a direct run at rest links its call's set and its tree's printing set with what each held",
  () => {
    const caller = new Set(["earlier caller value"])
    const printing = new Set(["earlier printing value"])
    const noop = defineTool({ description: "Return at once", execute: async () => ok("returned") })
    const held = heldSend()
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const retained = yield* stateWith(id, caller)
      // Fix round 1, item 1: a send installs the tree's printing set for the tree's live work in this process.
      yield* held.during(
        id,
        printing,
        Effect.gen(function* () {
          const result = yield* Effect.promise(() => retained.invokeTool("noop", {}))
          expect(result, result.error).toMatchObject({ status: "success" })
        }),
      )
      expect({
        printing: printing.has("earlier caller value"),
        caller: caller.has("earlier printing value"),
      }).toStrictEqual({
        printing: true,
        caller: true,
      })
    }).pipe(Effect.provide(treeSetup({ byModel: { watcher: { responses: [held.reply] } } }, { tools: { noop } }).layer))
  },
)

it.effect(
  "finding 11 rule 17 a create redacts the relationship's description and the child's title with the parent's set",
  () => {
    const secret = "display-secret-1111"
    const base = treeSetup({}, { side: { subagents: [{ agent: "asker", description: `Ask about ${secret}` }] } })
    const agents = (base.setup.agents ?? []).map((agent) =>
      agent.name === "asker" ? defineAgent({ ...agent, title: `Asker for ${secret}` }) : agent,
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const root = yield* stateAtRest(id)
      yield* Effect.promise(() => root.setEnv("PARENT_TOKEN", secret, { type: "secret" }))
      const ref = yield* createChild(id, "asker")
      const sql = yield* SqlClient
      const rows = yield* sql`SELECT title, description FROM subagents WHERE reference = ${ref}`
      expect(rows).toEqual([{ title: "Asker for [redacted]", description: "Ask about [redacted]" }])
    }).pipe(Effect.provide(makeLayer({ ...base.setup, agents })))
  },
)

it.effect("finding 12 rule 13 a create persists its child's validated arguments and starts from them", () => {
  const base = treeSetup()
  const prompts = (base.setup.prompts ?? []).map((prompt) =>
    prompt.name === "researcher"
      ? definePrompt({
          ...prompt,
          requiredSchema: z.object({ topic: z.string().trim(), category: z.string().default("research") }),
        })
      : prompt,
  )
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const child = yield* createChild(id, "researcher", "case", { topic: "  tides  " })
    yield* settled(child)
    const state = yield* stateAtRest(child)
    expect(state.arguments).toStrictEqual({ topic: "tides", category: "research" })
    const first = (yield* storedMessages(child)).messages.find((message) => message.role === "user")
    expect(first?.content).toBe("tides")
  }).pipe(Effect.provide(makeLayer({ ...base.setup, prompts })))
})

it.effect(
  "rule 13 a child whose schema transforms its arguments renders from the stored output without parsing it again",
  () => {
    const base = treeSetup()
    const prompts = (base.setup.prompts ?? []).map((prompt) =>
      prompt.name === "researcher"
        ? definePrompt({
            ...prompt,
            requiredSchema: z.object({ topic: z.string(), count: z.string().transform(Number) }) as never,
          })
        : prompt,
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const child = yield* createChild(id, "researcher", "case", { topic: "tides", count: "3" })
      yield* settled(child)
      expect((yield* stateAtRest(child)).arguments).toStrictEqual({ topic: "tides", count: 3 })
      const replies = (yield* storedMessages(child)).messages.filter((message) => message.role === "assistant")
      expect(replies.map((message) => message.content)).toStrictEqual(["researcher reply"])
    }).pipe(Effect.provide(makeLayer({ ...base.setup, prompts })))
  },
)

it.effect("rule 29 a child's side B prompt validates the invocation arguments against its own requiredSchema", () => {
  const base = treeSetup()
  const prompts = (base.setup.prompts ?? []).map((prompt) =>
    prompt.name === "notes" ? definePrompt({ ...prompt, requiredSchema: z.object({ phase: z.string() }) }) : prompt,
  )
  const agents = (base.setup.agents ?? []).map((agent) =>
    agent.name === "researcher"
      ? defineAgent({ ...agent, maxSessionTurns: 2, sideA: { prompt: "researcher" }, sideB: { prompt: "notes" } })
      : agent,
  )
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const child = yield* createChild(id, "researcher", "case", { topic: "tides" })
    yield* settled(child)
    const replies = (yield* storedMessages(child)).messages.map((message) => message.content)
    expect(replies).not.toContain("notes reply")
  }).pipe(Effect.provide(makeLayer({ ...base.setup, prompts, agents })))
})
