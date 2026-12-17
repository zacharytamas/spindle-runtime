import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, definePrompt, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { ConfigProvider, Effect } from "effect"
import { vi } from "vitest"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { entries, fromRegistry, startupOnly } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import type { Entry } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import { reached } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { childHandle, createChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const publicWrites = async (handle: ThreadState, target: ThreadState) => {
  await handle.setValue("key", 42)
  await handle.setEnv("COLOR", "violet", { type: "text" })
  await expect(target.getValue("key")).resolves.toBe(42)
  await expect(target.env("COLOR")).resolves.toBe("violet")
  const message = await handle.injectMessage({ role: "assistant", content: "draft" })
  await handle.updateMessage(message.id, { content: "edited" })
  expect((await target.getMessage(message.id))?.content).toBe("edited")
  await expect(handle.deleteMessage(message.id)).resolves.toBe(true)
  await handle.mkdirFile("/folder")
  await handle.writeFile("/folder/a", "hello", "text/plain")
  await handle.renameFile("/folder/a", "b")
  await handle.moveFile("/folder/b", "/saved")
  await expect(target.statFile("/saved")).resolves.not.toBeNull()
  await handle.unlinkFile("/saved")
  await handle.rmdirFile("/folder")
  await expect(target.statFile("/saved")).resolves.toBeNull()
  await handle.setStatus("available")
  await handle.notifyParent("progress")
}

const relaySetup = (created: string[]) => {
  const track = defineHook({
    id: "track",
    hook: "after_subagent_created",
    execute: async (_state, child) => {
      created.push(child.threadId)
    },
  })
  const answer = defineHandler({
    execute: async (s) => {
      await s.stopSession({ result: "answered" })
    },
  })
  const work = defineTool({
    description: "Return text containing the startup secret",
    execute: async () => ok("got startup value"),
  })
  const { setup } = treeSetup(
    {
      byModel: {
        asker: { responses: Array.from({ length: 4 }, () => ({ text: "asker reply" })) },
        notes: { responses: [{ text: "initial notes" }, { text: "queued notes" }, { text: "done" }] },
      },
    },
    { tools: { work }, hooks: [track], handlers: { answer } },
  )
  const agents = (setup.agents ?? []).map((a) =>
    a.name === "asker"
      ? defineAgent({
          ...a,
          hooks: ["track"],
          sideA: {
            prompt: "asker",
            subagents: [{ agent: "notes" }, { agent: "responder", maxInstances: 1, blocking: true }],
          },
        })
      : a,
  )
  agents.push(
    defineAgent({ name: "responder", sideA: { handler: "answer" }, sideB: { human: true } }),
    defineAgent({
      name: "successor",
      toolDescription: "Take over",
      exposeAsTool: true,
      sideA: { prompt: "notes" },
      sideB: { human: true },
    }),
  )
  const prompts = (setup.prompts ?? []).map((p) =>
    p.name === "asker"
      ? definePrompt({
          ...p,
          tools: ["work", "successor"],
          variables: [{ name: "STABLE", description: "Fixture secret", required: false, type: "secret" }],
        })
      : p,
  )
  return { ...setup, agents, prompts }
}

const quiet = (id: string) => ThreadSupervisor.use((s) => s.awaitQuiet(id))

const createChildren = (handle: ThreadState) =>
  Effect.gen(function* () {
    const create = (agent: string) => handle.invokeTool("subagent_create", { agent, name: agent, arguments: {} })
    expect(yield* Effect.promise(() => create("notes"))).toMatchObject({ status: "success" })
    yield* quiet(handle.threadId)
    for (let i = 0; i < 2; i++) {
      expect(yield* Effect.promise(() => create("responder"))).toMatchObject({ status: "success", result: "answered" })
      yield* quiet(handle.threadId)
    }
    const rows = yield* SubagentStore.use((s) => s.list(handle.threadId))
    expect(rows.map((r) => r.relationship).toSorted()).toStrictEqual(["notes", "responder"])
    return rows.map((r) => r.reference)
  })

const family = Effect.gen(function* () {
  const { id } = yield* createThread("assistant")
  const ref = yield* createChild(id, "asker")
  yield* settled(ref)
  const root = yield* stateAtRest(id)
  const live = yield* Effect.promise(() => childHandle(root, ref))
  return { id, ref, live, own: yield* stateAtRest(ref) }
})

const runRelays = (created: string[]) =>
  Effect.gen(function* () {
    const { id, ref, live, own } = yield* family
    const threads = yield* ThreadStore
    yield* Effect.promise(() => publicWrites(live, own))
    yield* quiet(id)
    const receipt = yield* Effect.promise(() => live.invokeTool("work", {}))
    const refs = yield* createChildren(live)
    expect(created.toSorted()).toStrictEqual(refs.toSorted())
    yield* Effect.promise(() => live.queueMessage({ role: "user", content: "queued" }))
    yield* settled(ref)
    yield* Effect.promise(() => live.runAgent("notes"))
    yield* settled(ref)
    expect((yield* storedMessages(ref)).messages.at(-1)?.content).toBe("queued notes")
    expect(yield* Effect.promise(() => live.invokeTool("successor", {}))).toMatchObject({ status: "success" })
    expect((yield* threads.getThread(ref)).agentId).toBe("successor")
    live.queueTool("work", {})
    yield* settled(ref)
    const history = (yield* storedMessages(ref)).messages
    expect(history).toContainEqual(expect.objectContaining({ role: "user", content: "queued" }))
    expect(history).toContainEqual(expect.objectContaining({ role: "tool", content: "got [redacted]" }))
    yield* Effect.promise(() => live.terminate())
    expect((yield* threads.getThread(ref)).terminated).toStrictEqual(expect.any(Number))
    expect(receipt).toStrictEqual(ok("got [redacted]"))
  })

const handoffSetup = (pause: ReturnType<typeof defineHook<"before_create_message">>) => {
  const { setup } = treeSetup({}, { hooks: [pause] })
  const agents = (setup.agents ?? []).map((a) => {
    if (a.name === "asker") {
      return defineAgent({ ...a, hooks: ["pause"] })
    }
    if (a.name === "notes") {
      return defineAgent({ ...a, name: "successor", exposeAsTool: true })
    }
    return a
  })
  const prompts = (setup.prompts ?? []).map((p) =>
    p.name === "notes"
      ? definePrompt({
          ...p,
          variables: [{ name: "POLICY", type: "secret", description: "Now private", required: false }],
        })
      : p,
  )
  return { ...setup, agents, prompts }
}

const handoffBetweenGateAndCommit = (entry: Entry) => {
  const entered = gate()
  const resume = gate()
  const seen: unknown[] = []
  const value = "sample-4227"
  const pause = defineHook({
    id: "pause",
    hook: "before_create_message",
    execute: async (_s, message) => {
      if (message.content !== value) {
        return message
      }
      seen.push(message.content)
      entered.release()
      await resume.opened
      return message
    },
  })
  let afterHandoff = false
  const reads: string[] = []
  const config = ConfigProvider.make((path) => {
    if (!afterHandoff) {
      return Effect.undefined
    }
    reads.push(path.join("."))
    return Effect.promise(async () => undefined)
  })
  return fromRegistry(
    entry,
    handoffSetup(pause),
    config,
    Effect.gen(function* () {
      const { live, own, ref } = yield* family
      const attempts = vi.spyOn(yield* MessageStore, "insertMessage")
      yield* Effect.promise(() => own.setEnv("POLICY", value, { type: "text" }))
      const pending = live.injectMessage({ role: "user", content: value })
      try {
        yield* Effect.promise(() => reached(entered, pending, "message hook"))
        expect(yield* Effect.promise(() => own.invokeTool("successor", {}))).toMatchObject({ status: "success" })
        expect((yield* (yield* ThreadStore).getThread(ref)).agentId).toBe("successor")
        attempts.mockClear()
        afterHandoff = true
      } finally {
        resume.release()
      }
      const saved = yield* Effect.promise(() => pending)
      expect(saved.content).toBe("[redacted]")
      expect(seen).toStrictEqual([value])
      expect(reads).toStrictEqual([])
      expect(attempts).toHaveBeenCalledOnce()
      const history = yield* Effect.promise(() => own.getMessages())
      expect(history.messages.filter((m) => m.id === saved.id).map((m) => m.content)).toStrictEqual(["[redacted]"])
    }),
  )
}

describe.each(entries)("%s", (entry) => {
  it.live("commits relayed writes, creates, handoff and synchronous admission with the provider offline", () => {
    const settings = startupOnly({ STABLE: "startup value" })
    const created: string[] = []
    return fromRegistry(
      entry,
      relaySetup(created),
      settings.config,
      Effect.gen(function* () {
        settings.close()
        yield* runRelays(created)
        expect(settings.startup.filter((name) => name === "STABLE")).toStrictEqual(["STABLE"])
        expect(settings.late).toStrictEqual([])
      }),
    )
  })

  it.effect(
    "a handoff between the gate and commit reclassifies the stored message without waiting or replaying its hook",
    () => handoffBetweenGateAndCommit(entry),
  )
})
