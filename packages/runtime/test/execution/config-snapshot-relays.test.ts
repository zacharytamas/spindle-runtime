import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, definePrompt, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { ConfigProvider, Effect, Layer } from "effect"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { entries, fromRegistry, startupOnly } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import type { Entry } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import { reached } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family, recordAdmissions } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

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
  const { setup } = treeSetup({}, { tools: { work }, hooks: [track], handlers: { answer } })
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
      : a
  )
  agents.push(
    defineAgent({ name: "responder", sideA: { handler: "answer" }, sideB: { human: true } }),
    defineAgent({
      name: "successor",
      toolDescription: "Take over",
      exposeAsTool: true,
      sideA: { prompt: "notes" },
      sideB: { human: true },
    })
  )
  const prompts = (setup.prompts ?? []).map((p) =>
    p.name === "asker"
      ? definePrompt({
          ...p,
          tools: ["work", "successor"],
          variables: [{ name: "STABLE", description: "Fixture secret", required: false, type: "secret" }],
        })
      : p
  )
  return { ...setup, agents, prompts }
}

const quiet = (id: string) => ThreadSupervisor.use((s) => s.awaitQuiet(id))

const createChildren = (handle: ThreadState) =>
  Effect.gen(function* createChildren() {
    const create = (agent: string) => handle.invokeTool("subagent_create", { agent, name: agent, arguments: {} })
    expect(yield* Effect.promise(() => create("notes"))).toMatchObject({ status: "success" })
    yield* quiet(handle.threadId)
    for (let i = 0; i < 2; i++) {
      expect(yield* Effect.promise(() => create("responder"))).toMatchObject({ status: "success", result: "answered" })
      yield* quiet(handle.threadId)
    }
    const rows = yield* SubagentStore.use((s) => s.list(handle.threadId))
    expect(rows.map((r) => r.relationship).sort()).toStrictEqual(["notes", "responder"])
    return rows.map((r) => r.reference)
  })

const runRelays = (created: string[]) =>
  Effect.gen(function* runRelays() {
    const { id, ref, live, own } = yield* family
    const admissions = yield* recordAdmissions
    yield* Effect.promise(() => publicWrites(live, own))
    yield* quiet(id)
    const receipt = yield* Effect.promise(() => live.invokeTool("work", {}))
    const refs = yield* createChildren(live)
    expect(created.toSorted()).toStrictEqual(refs.toSorted())
    yield* Effect.promise(() => live.queueMessage({ role: "user", content: "queued" }))
    yield* settled(ref)
    yield* Effect.promise(() => live.runAgent("notes"))
    yield* settled(ref)
    expect(yield* Effect.promise(() => live.invokeTool("successor", {}))).toMatchObject({ status: "success" })
    expect((yield* row(ref))?.agent_id).toBe("successor")
    live.queueTool("work", {})
    yield* settled(ref)
    expect((yield* admissions(ref)).map((r) => r.kind)).toStrictEqual(
      expect.arrayContaining(["message", "agent", "tool"])
    )
    yield* Effect.promise(() => live.terminate())
    expect((yield* row(ref))?.terminated_at).toStrictEqual(expect.any(Number))
    expect(receipt).toStrictEqual(ok("got [redacted]"))
  })

const handoffSetup = (pause: ReturnType<typeof defineHook<"before_create_message">>) => {
  const { setup } = treeSetup({}, { hooks: [pause] })
  const agents = (setup.agents ?? []).map((a) =>
    a.name === "asker"
      ? defineAgent({ ...a, hooks: ["pause"] })
      : a.name === "notes"
        ? defineAgent({ ...a, name: "successor", exposeAsTool: true })
        : a
  )
  const prompts = (setup.prompts ?? []).map((p) =>
    p.name === "notes"
      ? definePrompt({
          ...p,
          variables: [{ name: "POLICY", type: "secret", description: "Now private", required: false }],
        })
      : p
  )
  return { ...setup, agents, prompts }
}

const insertAttempts = (record: () => void) =>
  Layer.effect(
    MessageStore,
    MessageStore.use((store) =>
      Effect.succeed({
        ...store,
        insertMessage: (...args: Parameters<typeof store.insertMessage>) =>
          Effect.suspend(() => {
            record()
            return store.insertMessage(...args)
          }),
      })
    )
  ).pipe(Layer.provideMerge(inMemory))

const handoffBetweenGateAndCommit = (entry: Entry) => {
  const entered = gate()
  const resume = gate()
  const seen: unknown[] = []
  const pause = defineHook({
    id: "pause",
    hook: "before_create_message",
    execute: async (_s, message) => {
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
  let attempts = 0
  return fromRegistry(
    entry,
    handoffSetup(pause),
    config,
    Effect.gen(function* handoffBetweenGateAndCommit() {
      const { live, own, ref } = yield* family
      const value = "sample-4227"
      yield* Effect.promise(() => own.setEnv("POLICY", value, { type: "text" }))
      const pending = live.injectMessage({ role: "user", content: value })
      try {
        yield* Effect.promise(() => reached(entered, pending, "message hook"))
        expect(yield* Effect.promise(() => own.invokeTool("successor", {}))).toMatchObject({ status: "success" })
        expect((yield* row(ref))?.agent_id).toBe("successor")
        afterHandoff = true
      } finally {
        resume.release()
      }
      const saved = yield* Effect.promise(() => pending)
      expect(saved.content).toBe("[redacted]")
      expect(seen).toStrictEqual([value])
      expect({ reads, attempts }).toStrictEqual({ reads: [], attempts: 1 })
      const history = yield* Effect.promise(() => own.getMessages())
      expect(history.messages.filter((m) => m.id === saved.id).map((m) => m.content)).toStrictEqual(["[redacted]"])
    }),
    insertAttempts(() => {
      if (afterHandoff) {
        attempts++
      }
    })
  )
}

for (const entry of entries) {
  describe(entry, () => {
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
        })
      )
    })

    it.effect(
      "a handoff between the gate and commit reclassifies the stored message without waiting or replaying its hook",
      () => handoffBetweenGateAndCommit(entry)
    )
  })
}
