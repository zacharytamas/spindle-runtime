import { expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect, Fiber } from "effect"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { family, recordAdmissions, withExpiredChild } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { childHandle, invoke, row, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

it.effect("C21: runAgent wakes an idle child exactly once and preserves its assigned agent", () => {
  const entered = gate()
  const release = gate()
  const env = treeSetup({
    byModel: {
      notes: {
        responses: [
          async () => {
            entered.release()
            await release.opened
            return { text: "notes reply" }
          },
        ],
      },
    },
  })
  return Effect.gen(function* () {
    const { ref, live } = yield* family
    const admissions = yield* recordAdmissions
    try {
      yield* Effect.promise(() => live.runAgent("notes"))
      yield* Effect.promise(() => entered.opened)
      expect(yield* row(ref)).toMatchObject({ agent_id: "asker", run_state: "running" })
    } finally {
      release.release()
    }
    yield* settled(ref)
    expect((yield* admissions(ref)).map((r) => [r.kind, JSON.parse(r.payload).agentName, r.wake])).toStrictEqual([
      ["agent", "notes", 1],
    ])
    expect((yield* storedMessages(ref)).messages.map((m) => m.content)).toContain("notes reply")
    expect(env.providers.notes.requests).toHaveLength(1)
    expect(yield* row(ref)).toMatchObject({ agent_id: "asker", run_state: "idle" })
  }).pipe(Effect.provide(env.layer))
})

it.effect("C21: a running child takes runAgent entries in admission order", () => {
  const entered = gate()
  const release = gate()
  const order: string[] = []
  const reply = (name: string) => () => {
    order.push(name)
    return { text: name }
  }
  const env = treeSetup({
    byModel: {
      asker: {
        responses: [
          async () => {
            entered.release()
            await release.opened
            return reply("asker")()
          },
        ],
      },
      notes: { responses: [reply("notes")] },
      watcher: { responses: [reply("watcher")] },
    },
  })
  return Effect.gen(function* () {
    const { ref, live } = yield* family
    const send = yield* Effect.forkScoped(sendMessage(ref, "go"))
    yield* Effect.promise(() => entered.opened)
    try {
      const original = yield* row(ref)
      expect(original?.flow_id).toStrictEqual(expect.any(String))
      yield* Effect.promise(async () => {
        await live.runAgent("notes")
        await live.runAgent("watcher")
      })
      expect((yield* row(ref))?.flow_id).toBe(original?.flow_id)
      expect(order).toStrictEqual([])
    } finally {
      release.release()
    }
    yield* Fiber.join(send)
    yield* settled(ref)
    expect(order).toStrictEqual(["asker", "notes", "watcher"])
    expect((yield* row(ref))?.agent_id).toBe("asker")
  }).pipe(Effect.provide(env.layer))
})

it.effect("C21: expired and terminated runAgent calls admit nothing", () => {
  const env = withExpiredChild()
  return Effect.gen(function* () {
    const { ref, live, expired, own } = yield* env.handles
    const admissions = yield* recordAdmissions
    const late = yield* Effect.promise(() => attempt(() => expired.runAgent("notes")))
    const accepted = yield* Effect.promise(() => attempt(() => live.runAgent("notes")))
    yield* settled(ref)
    yield* Effect.promise(() => own.terminate())
    const dead = yield* Effect.promise(() => attempt(() => live.runAgent("notes")))
    expect([late, accepted, dead]).toStrictEqual(["HandleExpired", "done", "ThreadTerminated"])
    expect((yield* admissions(ref)).map((r) => JSON.parse(r.payload).agentName)).toStrictEqual(["notes"])
  }).pipe(Effect.provide(env.layer))
})

type WriterKind = "tool" | "hook" | "handler"

const writerPackage = (kind: WriterKind, relay: (s: ThreadState) => Promise<void>) => {
  const provider = new ScriptedProvider([{ text: "packed notes ran" }])
  return {
    packageId: "writer",
    entryAgents: ["owner"],
    agents: [
      defineAgent({
        name: "owner",
        exposeAsTool: true,
        toolDescription: "Coordinate notes",
        sideA: kind === "handler" ? { handler: "relay" } : { prompt: "owner", stopOnResponse: true },
        sideB: { human: true },
        ...(kind === "hook" && { parentHooks: [{ hook: "relay", reason: "Observe parent messages" }] }),
      }),
      defineAgent({ name: "notes", sideA: { prompt: "notes", stopOnResponse: true }, sideB: { human: true } }),
    ],
    models: [defineModel({ name: "packed", model: "packed", provider: provider.factory })],
    prompts: [
      definePrompt({ name: "owner", model: "packed", prompt: "Owner", toolDescription: "Owner", tools: ["relay"] }),
      definePrompt({ name: "notes", model: "packed", prompt: "Take notes", toolDescription: "Notes" }),
    ],
    tools: {
      relay: defineTool({
        description: "Relay",
        execute: async (s: ThreadState) => {
          await relay(s)
          return ok("done")
        },
      }),
    },
    hooks: [
      defineHook({
        id: "relay",
        hook: "before_create_message",
        execute: async (s, m) => {
          if (m.content === "go") {
            await relay(s)
          }
          return m
        },
      }),
    ],
    handlers: { relay: defineHandler({ execute: relay }) },
  }
}

for (const kind of ["tool", "hook", "handler"] as const) {
  it.effect(`C21: runAgent resolves in the packed ${kind}'s namespace`, () => {
    const observations: string[] = []
    const relay = async (state: ThreadState) => {
      const [entry] = state.children
      expect.assert(entry)
      const child = await childHandle(state, entry.reference)
      observations.push(await attempt(() => child.runAgent("notes")))
    }
    const base = treeSetup().setup
    const layer = makeLayer({
      ...base,
      side: { subagents: [{ agent: "writer/owner" }] },
      packages: [writerPackage(kind, relay)],
    })
    return Effect.gen(function* () {
      // The packed parent hook runs on the global assistant. Resolving against that thread's
      // assigned agent would choose the global notes instead of the private writer/notes.
      const { id } = yield* createThread(kind === "hook" ? "assistant" : "writer/owner")
      const { id: ref } = yield* seedChild(id)
      const admissions = yield* recordAdmissions
      if (kind === "tool") {
        yield* invoke(id, "relay")
      } else {
        yield* sendMessage(id, "go")
      }
      expect(observations).toStrictEqual(["done"])
      yield* settled(ref)
      expect(
        (yield* admissions(ref)).filter((r) => r.kind === "agent").map((r) => JSON.parse(r.payload).agentName),
      ).toStrictEqual(["writer/notes"])
      expect((yield* storedMessages(ref)).messages.map((m) => m.content)).toContain("packed notes ran")
    }).pipe(Effect.provide(layer))
  })
}
