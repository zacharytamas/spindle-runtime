import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Context, Effect, Fiber, Layer, Predicate } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { pendingWake } from "#runtime/test/execution/durable-work-fixtures.ts"
import { heldSend, row, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

// A second supervisor over the same store, as another process on the same file.
const peer = Effect.map(Layer.build(supervisorLayer()), (context) => Context.get(context, ThreadSupervisor))

const contents = (id: string) => Effect.map(storedMessages(id), (stored) => stored.messages.map((m) => m.content))
const replies = (id: string) =>
  Effect.map(storedMessages(id), (stored) =>
    stored.messages.filter((m) => m.role === "assistant" && Predicate.isNullish(m.tool_calls)).map((m) => m.content),
  )
const childOf = (root: string) =>
  Effect.gen(function* () {
    const child = (yield* seedChild(root)).id
    yield* SqlClient.use((sql) => sql`UPDATE threads SET initialized_at=1 WHERE id=${child}`)
    return child
  })

describe("fix round 1, what a claim runs with", () => {
  // Audit finding 1: a claim during the tree's live work in this process keeps the sending command's classifications,
  // so a child woken by its own claim redacts a value that only the send's printing set holds before it stores it.
  it.effect("item 1 a child's claim during a send's live work redacts a value only that send classified", () => {
    const value = "send-only-value-7310"
    const echo = defineTool({
      description: "Write a value into the thread's history",
      execute: async (state: ThreadState) => {
        await state.injectMessage({ role: "assistant", content: `echo ${value}`, silent: true })
        return ok("echoed")
      },
    })
    const held = heldSend()
    const asker = { responses: [{ toolCalls: [{ name: "echo", arguments: {} }] }, { text: "done" }] }
    return Effect.gen(function* () {
      const { id: root } = yield* createThread("assistant")
      const child = yield* childOf(root)
      yield* held.during(
        root,
        new Set([value]),
        Effect.gen(function* () {
          yield* pendingWake(child, "go")
          yield* ThreadSupervisor.use((supervisor) => supervisor.control(child).wake)
          yield* settled(child)
        }),
      )
      const stored = yield* contents(child)
      expect({
        redacted: stored.includes("echo [redacted]"),
        leaked: stored.some((c) => c?.includes(value)),
      }).toStrictEqual({
        redacted: true,
        leaked: false,
      })
    }).pipe(
      Effect.provide(
        treeSetup({ byModel: { watcher: { responses: [held.reply] }, asker } }, { tools: { echo } }).layer,
      ),
    )
  })

  // Server rule 24: once the tree has no live work in this process, the next claim no longer reaches the send's set.
  it.effect("item 1 a claim after the tree's live work ended no longer learns into the send's printing set", () => {
    const learned = "learned-after-7311"
    const printing = new Set<string>()
    const learn = defineTool({
      description: "Learn a secret",
      execute: async (state: ThreadState) => {
        await state.setEnv("LATER", learned, { type: "secret" })
        return ok("learned")
      },
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* ThreadSupervisor.use((supervisor) => supervisor.send(id, "install", { secrets: printing }))
      const retained = yield* stateAtRest(id)
      expect(yield* Effect.promise(() => retained.invokeTool("learn", {}))).toStrictEqual(ok("learned"))
      expect(printing.has(learned)).toBe(false)
    }).pipe(Effect.provide(treeSetup({}, { tools: { learn } }).layer))
  })

  // A peer process rebuilds what it can: its registry's declarations and the target's sealed rows.
  it.effect("item 1 a peer's claim redacts a value the target's sealed rows classify", () => {
    const value = "sealed-row-value-7312"
    const echo = defineTool({
      description: "Write a value into the thread's history",
      execute: async (state: ThreadState) => {
        await state.injectMessage({ role: "assistant", content: `echo ${value}`, silent: true })
        return ok("echoed")
      },
    })
    const asker = { responses: [{ toolCalls: [{ name: "echo", arguments: {} }] }, { text: "done" }] }
    return Effect.gen(function* () {
      const { id: root } = yield* createThread("assistant")
      const child = yield* childOf(root)
      yield* ThreadStore.use((store) => store.setEnv(child, "TOKEN", value, "secret", external))
      const other = yield* peer
      yield* pendingWake(child, "go")
      yield* other.control(child).wake
      yield* other.settled(child)
      expect(yield* contents(child)).toContain("echo [redacted]")
    }).pipe(Effect.scoped, Effect.provide(treeSetup({ byModel: { asker } }, { tools: { echo } }).layer))
  })

  // Audit finding 7: a root no send pinned runs the project's providers, even in a process whose default is local.
  it.effect("item 7 an unpinned root runs the project provider in a process whose default is a local script", () => {
    const local = new ScriptedProvider([{ text: "LOCAL SCRIPT" }, { text: "LOCAL SCRIPT" }])
    const lead = { responses: [{ text: "project one" }, { text: "project two" }] }
    return Effect.gen(function* () {
      const { id: root } = yield* createThread("assistant")
      yield* Effect.scoped(Effect.flatMap(peer, (other) => other.send(root, "plain send")))
      yield* pendingWake(root, "next")
      yield* ThreadSupervisor.use((supervisor) => supervisor.control(root).wake)
      yield* settled(root)
      expect({
        replies: yield* replies(root),
        local: local.requests.length,
        pin: (yield* row(root))?.script_holder,
      }).toStrictEqual({ replies: ["project one", "project two"], local: 0, pin: null })
    }).pipe(Effect.provide(makeLayer(treeSetup({ byModel: { lead } }).setup, { defaults: { provider: local } })))
  })

  // Audit finding 7: a provider passed to one send pins the root, and every claim of its holder, a child's included,
  // runs that provider.
  it.effect("item 7 a pinned root's child runs the provider its holder's send installed", () => {
    const installed = new ScriptedProvider([{ text: "installation" }, { text: "installed child" }])
    const fixture = treeSetup()
    return Effect.gen(function* () {
      const { id: root } = yield* createThread("assistant")
      const child = yield* childOf(root)
      yield* ThreadSupervisor.use((supervisor) => supervisor.send(root, "install", { provider: installed }))
      const local = yield* stateAtRest(child)
      yield* Effect.promise(() => local.queueMessage({ role: "user", content: "next" }))
      yield* settled(child)
      expect({
        replies: yield* replies(child),
        installed: installed.requests.length,
        project: fixture.providers.asker.requests.length,
      }).toStrictEqual({ replies: ["installed child"], installed: 2, project: 0 })
    }).pipe(Effect.provide(fixture.layer))
  })
})

describe("fix round 2, what a claim runs with", () => {
  // Recheck 1, item E: the run a send starts on its own claim keeps its own lease on the printing set the send installed,
  // so interrupting only the sender leaves the tree's live work linked to that set while the run goes on.
  it.effect("item E a send's run keeps the tree's printing set after only its sender is interrupted", () => {
    const entered = gate()
    const end = gate()
    const lead = {
      responses: [
        async () => {
          entered.release()
          await end.opened
          return { text: "ok" }
        },
      ],
    }
    const noop = defineTool({ description: "Constant", execute: async () => ok("ok") })
    return Effect.gen(function* () {
      const supervisor = yield* ThreadSupervisor
      const { id: root } = yield* createThread("assistant")
      const childId = yield* childOf(root)
      const child = yield* ThreadStore.use((store) => store.getThread(childId))
      const printing = new Set<string>()
      const sending = yield* Effect.forkChild(supervisor.send(root, "install", { secrets: printing }))
      yield* Effect.promise(() => entered.opened)
      const links = (marker: string) =>
        Effect.gen(function* () {
          const { state } = yield* atRest(child, supervisor.control(child.id), {
            learn: false,
            secrets: new Set([marker]),
          })
          yield* Effect.promise(() => state.invokeTool("noop", {}))
          return printing.has(marker)
        })
      const during = yield* links("marker-during-send")
      yield* Fiber.interrupt(sending)
      const after = {
        during,
        state: (yield* row(root))?.run_state,
        linked: yield* links("marker-after-sender"),
      }
      end.release()
      yield* settled(root)
      expect(after).toStrictEqual({ during: true, state: "running", linked: true })
    }).pipe(Effect.provide(treeSetup({ byModel: { lead } }, { tools: { noop } }).layer))
  })
})
