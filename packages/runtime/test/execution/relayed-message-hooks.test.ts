import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, defineTool } from "@standardagents/spec"
import type { AttachmentRef, Message, ThreadState } from "@standardagents/spec"
import { Array as Arr, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { NestedWriteLimit } from "#runtime/execution/hooks.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { classify, family, holdingConnection, secret } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { childHandle, row, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

it.effect("C23: create and update hooks see redacted snapshots and the insert keeps role and provenance", () => {
  const seen: unknown[] = []
  const create = defineHook({
    id: "draft",
    hook: "before_create_message",
    execute: async (_, m) => {
      seen.push([m.content, m.metadata])
      return m
    },
  })
  const update = defineHook({
    id: "patch",
    hook: "before_update_message",
    execute: async (_, id, patch) => {
      seen.push([id, patch])
      return patch
    },
  })
  const setup = withAgentHooks(treeSetup({}, { hooks: [create, update] }).setup, { asker: ["draft", "patch"] })
  return Effect.gen(function* () {
    const { id, ref, live, own } = yield* family
    const another = yield* stateAtRest(id)
    yield* Effect.promise(() => classify(another))
    const other = "target-value-1041"
    yield* Effect.promise(() => own.setEnv("TARGET", other, { type: "secret" }))
    const content = `from ${secret} to ${other}`
    const redacted = "from [redacted] to [redacted]"
    const created = yield* holdingConnection(
      Effect.sync(() => {
        const draft = { role: "assistant" as const, content, metadata: { note: content } }
        const pending = live.injectMessage(draft)
        draft.content = "reused"
        draft.metadata.note = "reused"
        return { pending }
      }),
    )
    const message = yield* Effect.promise(() => created.pending)
    expect(message).toMatchObject({
      role: "assistant",
      content: redacted,
      metadata: { note: redacted, forwarded_from: id },
    })
    const patched = yield* holdingConnection(
      Effect.sync(() => {
        const patch = { content: `edit ${content}`, metadata: { edit: content } }
        const pending = live.updateMessage(message.id, patch)
        patch.content = "reused"
        patch.metadata.edit = "reused"
        return { pending }
      }),
    )
    yield* Effect.promise(() => patched.pending)
    expect(seen).toMatchObject([
      [redacted, { note: redacted }],
      [message.id, { content: `edit ${redacted}`, metadata: { edit: redacted } }],
    ])
    expect(yield* Effect.promise(() => own.getMessage(message.id))).toMatchObject({
      role: "assistant",
      content: `edit ${redacted}`,
      metadata: { note: redacted, edit: redacted, forwarded_from: id },
    })
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    expect(yield* Effect.promise(() => parent.injectMessage({ role: "assistant", content: "up" }))).toMatchObject({
      role: "assistant",
      subagent_id: ref,
      metadata: { subagent_id: ref },
    })
  }).pipe(Effect.provide(makeLayer(setup)))
})

it.effect("C36: a classified update id is refused before the first target hook", () => {
  const seen: string[] = []
  const hook = defineHook({
    id: "updates",
    hook: "before_update_message",
    execute: async (_, id, patch) => {
      seen.push(id)
      return patch
    },
  })
  const setup = withAgentHooks(treeSetup({}, { hooks: [hook] }).setup, { asker: ["updates"] })
  return Effect.gen(function* () {
    const { id, own, live } = yield* family
    const writer = yield* stateAtRest(id)
    yield* Effect.promise(async () => {
      const a = await own.injectMessage({ role: "user", content: "protected" })
      const b = await own.injectMessage({ role: "user", content: "control" })
      await classify(writer, a.id)
      const refused = await attempt(() => live.updateMessage(a.id, { content: "changed" }))
      const accepted = await attempt(() => live.updateMessage(b.id, { content: "changed" }))
      expect({ refused, accepted, seen }).toStrictEqual({ refused: "SecretInValue", accepted: "done", seen: [b.id] })
      await expect(own.getMessage(a.id)).resolves.toMatchObject({ content: "protected" })
    })
  }).pipe(Effect.provide(makeLayer(setup)))
})

it.effect("C19: only a post-termination handle can inject and refused writes run no target hook", () => {
  const seen: string[] = []
  const create = defineHook({
    id: "create",
    hook: "before_create_message",
    execute: async (_, m) => {
      seen.push(String(m.content))
      return m
    },
  })
  const update = defineHook({
    id: "update",
    hook: "before_update_message",
    execute: async (_, id, m) => {
      seen.push(id)
      return m
    },
  })
  const setup = withAgentHooks(treeSetup({}, { hooks: [create, update] }).setup, { asker: ["create", "update"] })
  return Effect.gen(function* () {
    const { ref, root, own, live } = yield* family
    yield* Effect.promise(async () => {
      const msg = await own.injectMessage({ role: "user", content: "original" })
      await own.terminate()
      const fresh = await childHandle(root, ref)
      seen.length = 0
      const draft = { role: "system" as const, content: "postmortem" }
      const old = await attempt(() => live.injectMessage(draft))
      const others = []
      for (const h of [live, fresh]) {
        others.push(
          await attempt(() => h.updateMessage(msg.id, { content: "changed" })),
          await attempt(() => h.deleteMessage(msg.id)),
        )
      }
      expect({ old, others, seen }).toStrictEqual({
        old: "ThreadTerminated",
        others: Arr.replicate("ThreadTerminated", 4),
        seen: [],
      })
      const inserted = await fresh.injectMessage(draft)
      await expect(own.getMessage(inserted.id)).resolves.toMatchObject(draft)
      await expect(own.getMessage(msg.id)).resolves.toMatchObject({ content: "original" })
      expect(seen).toStrictEqual(["postmortem"])
    })
  }).pipe(Effect.provide(makeLayer(setup)))
})

it.effect("C32: an active runAgent leaves external writes on the stored agent with no flow", () => {
  const entered = gate()
  const release = gate()
  const tag = (id: string) =>
    defineHook({
      id,
      hook: "before_create_message",
      execute: async (s, m) =>
        m.content === "outside" ? { ...m, metadata: { ...m.metadata, hook: id, at_rest: s.execution === null } } : m,
    })
  const { setup } = treeSetup(
    {
      byModel: {
        notes: {
          responses: [
            async () => {
              entered.release()
              await release.opened
              return { text: "done" }
            },
          ],
        },
      },
    },
    { hooks: [tag("original"), tag("active")] },
  )
  return Effect.gen(function* () {
    const { ref, live } = yield* family
    const sql = yield* SqlClient
    try {
      yield* Effect.promise(() => live.runAgent("notes"))
      yield* Effect.promise(() => entered.opened)
      expect(yield* row(ref)).toMatchObject({ agent_id: "asker", run_state: "running" })
      const msg = yield* Effect.promise(() => live.injectMessage({ role: "system", content: "outside" }))
      expect(msg.metadata).toMatchObject({ hook: "original", at_rest: true })
      expect(yield* sql`SELECT flow_id FROM messages WHERE id=${msg.id}`).toEqual([{ flow_id: null }])
    } finally {
      release.release()
    }
    yield* settled(ref)
  }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["original"], notes: ["active"] }))))
})

it.effect("C32: a retained handle runs the new agent's hooks after durable handoff", () => {
  const tag = (id: string) =>
    defineHook({ id, hook: "before_create_message", execute: async (_, m) => ({ ...m, content: id }) })
  const { setup } = treeSetup({}, { hooks: [tag("first"), tag("second")] })
  return Effect.gen(function* () {
    const { ref, own, live } = yield* family
    const draft = { role: "user" as const, content: "marker" }
    expect((yield* Effect.promise(() => live.injectMessage(draft))).content).toBe("first")
    expect(yield* Effect.promise(() => own.invokeTool("successor", {}))).toMatchObject({ status: "success" })
    expect((yield* row(ref))?.agent_id).toBe("successor")
    expect((yield* Effect.promise(() => live.injectMessage(draft))).content).toBe("second")
  }).pipe(
    Effect.provide(
      makeLayer(
        withAgentHooks(
          {
            ...setup,
            agents: (setup.agents ?? []).map((a) =>
              a.name === "notes" ? defineAgent({ ...a, name: "successor", exposeAsTool: true }) : a,
            ),
          },
          { asker: ["first"], successor: ["second"] },
        ),
      ),
    ),
  )
})

it.effect("C27: alternating hooks stop at NestedWriteTooDeep across threads", () => {
  const errors: string[] = []
  const visits: string[] = []
  const ping = defineHook({
    id: "ping",
    hook: "before_create_message",
    execute: async (state, m) => {
      visits.push(state.threadId)
      // A broken depth counter must fail promptly without unbounded recursion.
      if (visits.length < 8) {
        let other: ThreadState | null
        if (m.content === "local") {
          other = state
        } else if (state.children[0]) {
          other = await childHandle(state, state.children[0].reference)
        } else {
          other = await state.getParentThread()
        }
        expect.assert(other)
        const draft = { role: "user" as const, content: m.content === "local" ? "local" : "ping" }
        errors.push(await attempt(() => other.injectMessage(draft)))
      }
      return m
    },
  })
  const { setup } = treeSetup({}, { hooks: [ping], agent: { hooks: ["ping"] } })
  return Effect.gen(function* () {
    const { id, ref, own, live } = yield* family
    yield* Effect.promise(() => own.injectMessage({ role: "user", content: "local" }))
    const localDepth = visits.length
    expect(localDepth).toBeGreaterThan(1)
    expect(localDepth).toBeLessThan(8)
    expect(errors).toContain("NestedWriteTooDeep")
    errors.length = 0
    visits.length = 0
    yield* Effect.promise(() => live.injectMessage({ role: "user", content: "ping" }))
    expect(visits).toStrictEqual(Array.from({ length: localDepth }, (_, i) => (i % 2 === 0 ? ref : id)))
    expect(errors).toContain("NestedWriteTooDeep")
  }).pipe(
    Effect.provideService(NestedWriteLimit, 2),
    Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["ping"] }))),
  )
})

for (const phase of ["before", "after"] as const) {
  it.effect(`C38: abort during ${phase}_create_message preserves earlier writes and reports the insert outcome`, () => {
    const entered = gate()
    const release = gate()
    let receipt: Promise<string> | undefined
    let inserted: Message | undefined
    const hold = async (s: ThreadState) => {
      await s.setValue("hook-committed", true)
      entered.release()
      await release.opened
    }
    const hook =
      phase === "before"
        ? defineHook({
            id: "hold",
            hook: "before_create_message",
            execute: async (s, m) => {
              if (m.content === "deliver") {
                await hold(s)
              }
              return m
            },
          })
        : defineHook({
            id: "hold",
            hook: "after_create_message",
            execute: async (s, m) => {
              if (m.content === "deliver") {
                await hold(s)
              }
            },
          })
    const relay = defineTool({
      description: "Deliver one message",
      execute: async (s) => {
        const child = await firstChild(s)
        receipt = attempt(async () => {
          inserted = await child.injectMessage({ role: "user", content: "deliver" })
        })
        return ok(await receipt)
      },
    })
    const { setup } = treeSetup({}, { hooks: [hook], tools: { relay } })
    return Effect.gen(function* () {
      const { id, ref, root, live, own } = yield* family
      const pending = root.invokeTool("relay", {})
      try {
        yield* Effect.promise(() => reached(entered, pending, "target hook"))
        yield* ThreadSupervisor.use((s) => s.abort(id))
        yield* TestClock.adjust("1 millis")
        expect.assert(receipt)
        const delivered = receipt
        expect(yield* Effect.promise(() => Promise.race([delivered, Promise.resolve("still in hook")]))).not.toBe(
          "still in hook",
        )
      } finally {
        release.release()
      }
      yield* Effect.promise(() => pending)
      expect.assert(receipt)
      const status = yield* Effect.promise(() => Promise.resolve(receipt))
      const sql = yield* SqlClient
      const rows = () => sql`SELECT id FROM messages WHERE thread_id=${ref} AND content='deliver'`
      expect(yield* Effect.promise(() => own.getValue("hook-committed"))).toBe(true)
      if (phase === "after") {
        expect(status).toBe("done")
        expect.assert(inserted)
        const { id } = inserted
        const stored = yield* Effect.promise(() => own.getMessage(id))
        expect(inserted).toStrictEqual(stored)
        expect(yield* rows()).toEqual([{ id: inserted.id }])
      } else {
        expect(status).not.toBe("done")
        expect(yield* rows()).toStrictEqual([])
      }
      if (status !== "done") {
        yield* Effect.promise(() => live.injectMessage({ role: "user", content: "deliver" }))
      }
      expect(yield* rows()).toHaveLength(1)
    }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["hold"] }))))
  })
}

// Fix round 1, S5: the commit redacts every persisted text field a hook can write, not only content and metadata, and
// keeps the runtime's provenance.
it.effect("C36: a message commit redacts every text field a target hook wrote and keeps provenance", () => {
  const entered = gate()
  const finish = gate()
  const label = "audit-fixture-label"
  let file: AttachmentRef | undefined
  const tag = defineHook({
    id: "tag",
    hook: "before_create_message",
    execute: async (_, m) => {
      entered.release()
      await finish.opened
      expect.assert(file)
      const text = m.content ?? ""
      return {
        ...m,
        name: text,
        tool_call_id: text,
        reasoning_content: text,
        reasoning_details: text,
        prompt: text,
        metadata: { ...m.metadata, [text]: text, subagent_id: text },
        attachments: [{ ...file, name: text, description: text }],
      }
    },
  })
  const { setup } = treeSetup({}, { hooks: [tag], agent: { hooks: ["tag"] } })
  return Effect.gen(function* () {
    const { id, ref, own, root } = yield* family
    yield* Effect.promise(() => root.writeFile("/doc", "parent file", "text/plain"))
    file = yield* FileStore.use((s) => s.attachmentRef(id, parseFilePath("/doc"), external))
    const separate = yield* stateAtRest(ref)
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    const pending = parent.injectMessage({ role: "assistant", content: label })
    try {
      yield* Effect.promise(() => reached(entered, pending, "draft"))
      yield* Effect.promise(() => separate.setEnv("FIXTURE", label, { type: "secret" }))
    } finally {
      finish.release()
    }
    const message = yield* Effect.promise(() => pending)
    const sql = yield* SqlClient
    const [stored] = yield* sql<
      Record<string, unknown>
    >`SELECT * FROM messages WHERE thread_id=${id} AND id=${message.id}`
    expect(JSON.stringify(stored)).not.toContain(label)
    expect(stored).toMatchObject({
      name: "[redacted]",
      tool_call_id: "[redacted]",
      reasoning_content: "[redacted]",
      reasoning_details: "[redacted]",
      prompt: "[redacted]",
      subagent_id: ref,
    })
    expect(JSON.parse(String(stored?.metadata))).toStrictEqual({ "[redacted]": "[redacted]", subagent_id: ref })
    expect(JSON.parse(String(stored?.attachments))).toMatchObject([
      { id: file?.id, path: "/doc", name: "[redacted]", description: "[redacted]" },
    ])
  }).pipe(Effect.provide(makeLayer(setup)))
})

it.effect("C36: a message commit redacts a classification made while its target hook was running", () => {
  const entered = gate()
  const release = gate()
  const inspect = defineHook({
    id: "inspect",
    hook: "before_create_message",
    execute: async (_, m) => {
      expect(m.content).toBe(secret)
      entered.release()
      await release.opened
      return { ...m, metadata: { ...m.metadata, embedded: secret } }
    },
  })
  const { setup } = treeSetup({}, { hooks: [inspect] })
  return Effect.gen(function* () {
    const { id, own, live } = yield* family
    const separate = yield* stateAtRest(id)
    const pending = live.injectMessage({ role: "user", content: secret })
    try {
      yield* Effect.promise(() => reached(entered, pending, "draft inspected before classification"))
      yield* Effect.promise(() => classify(separate))
    } finally {
      release.release()
    }
    const committed = yield* Effect.promise(() => pending)
    expect(committed).toMatchObject({ content: "[redacted]", metadata: { embedded: "[redacted]" } })
    expect(yield* Effect.promise(() => own.getMessage(committed.id))).toMatchObject({
      content: "[redacted]",
      metadata: { embedded: "[redacted]" },
    })
  }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["inspect"] }))))
})

// Fix round 1, S2: the member's termination condition is checked at each target hook's entry, so a termination stored
// after the write's precheck and before its first hook runs no hook and decides the call.
for (const member of ["injectMessage", "updateMessage"] as const) {
  it.effect(`C38: a termination stored after the ${member} precheck runs no target hook`, () => {
    const read = gate()
    const resume = gate()
    let entries = 0
    let pause = false
    const observe =
      member === "injectMessage"
        ? defineHook({
            id: "observe",
            hook: "before_create_message",
            execute: async (_, m) => {
              entries++
              return m
            },
          })
        : defineHook({
            id: "observe",
            hook: "before_update_message",
            execute: async (_, _id, patch) => {
              entries++
              return patch
            },
          })
    // The precheck's store read returns, then the call waits at a point the test controls.
    const stores = Layer.effect(
      RunStore,
      Effect.gen(function* () {
        const runs = yield* RunStore
        return {
          ...runs,
          precheck: (...args: Parameters<typeof runs.precheck>) =>
            Effect.tap(runs.precheck(...args), () =>
              pause
                ? Effect.promise(async () => {
                    pause = false
                    read.release()
                    await resume.opened
                  })
                : Effect.void,
            ),
        }
      }),
    ).pipe(Layer.provideMerge(inMemory))
    const setup = withAgentHooks(treeSetup({}, { hooks: [observe] }).setup, { asker: ["observe"] })
    return Effect.gen(function* () {
      const { own, live } = yield* family
      const { id } = yield* Effect.promise(() => own.injectMessage({ role: "user", content: "original" }))
      entries = 0
      pause = true
      const receipt = attempt(() =>
        member === "injectMessage"
          ? live.injectMessage({ role: "user", content: "message" })
          : live.updateMessage(id, { content: "changed" }),
      )
      try {
        yield* Effect.promise(() => reached(read, receipt, "precheck completed"))
        yield* Effect.promise(() => own.terminate())
      } finally {
        resume.release()
      }
      expect({ receipt: yield* Effect.promise(() => receipt), entries }).toStrictEqual({
        receipt: "ThreadTerminated",
        entries: 0,
      })
      expect((yield* Effect.promise(() => own.getMessages())).messages.map((m) => m.content)).toStrictEqual([
        "original",
      ])
    }).pipe(Effect.provide(makeLayer(setup, { stores })))
  })
}

// Fix round 1, S2: a termination of the target interrupts the running target hook as an abort of the chain does, the
// member's own commit decides its receipt, and the hook's handles authorize no later write.
for (const phase of ["before", "after"] as const) {
  it.effect(`C38: target termination ends the running ${phase} hook and fences its later writes`, () => {
    const entered = gate()
    const finish = gate()
    const lateWrite = gate()
    let late: string | undefined
    const hold = async (s: ThreadState) => {
      const parent = await s.getParentThread()
      expect.assert(parent)
      entered.release()
      await finish.opened
      late = await attempt(() => parent.setValue("from-cancelled-hook", true))
      lateWrite.release()
    }
    const hook =
      phase === "before"
        ? defineHook({
            id: "pause",
            hook: "before_create_message",
            execute: async (s, m) => {
              await hold(s)
              return m
            },
          })
        : defineHook({
            id: "pause",
            hook: "after_create_message",
            execute: async (s) => {
              await hold(s)
            },
          })
    const setup = withAgentHooks(treeSetup({}, { hooks: [hook] }).setup, { asker: ["pause"] })
    return Effect.gen(function* () {
      const { own, live, root } = yield* family
      const call = attempt(() => live.injectMessage({ role: "user", content: "delivery" }))
      let timely: string
      try {
        yield* Effect.promise(() => reached(entered, call, "hook entry"))
        yield* Effect.promise(() => own.terminate())
        yield* TestClock.adjust("1 millis")
        timely = yield* Effect.promise(() => Promise.race([call, Promise.resolve("waiting")]))
      } finally {
        finish.release()
      }
      yield* Effect.promise(() => lateWrite.opened)
      const expected = phase === "before" ? "ThreadTerminated" : "done"
      expect({
        timely,
        final: yield* Effect.promise(() => call),
        late,
        marker: yield* Effect.promise(() => root.getValue("from-cancelled-hook")),
        stored: (yield* Effect.promise(() => own.getMessages())).messages.map((m) => m.content),
      }).toStrictEqual({
        timely: expected,
        final: expected,
        late: "HandleExpired",
        marker: null,
        stored: phase === "before" ? [] : ["delivery"],
      })
    }).pipe(Effect.provide(makeLayer(setup)))
  })
}

// Fix round 2, T4: a hook-chosen id is refused at commit when the full set holds a value of it, inside the insert's
// transaction and before the uniqueness check, with the HookFailed a live-set refusal gives. A trigger that refuses the
// id at SQLite proves that no insert reached the table.
it.effect("C36: a hook-chosen id that only the full set classifies is refused before the insert", () => {
  const choice = "sample-message-identifier"
  const choose = defineHook({
    id: "choose",
    hook: "before_create_message",
    execute: async (_, draft) => ({ ...draft, id: choice }),
  })
  const { setup } = treeSetup({}, { hooks: [choose], agent: { hooks: ["choose"] } })
  return Effect.gen(function* () {
    const { ref, own } = yield* family
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    const sql = yield* SqlClient
    yield* sql`CREATE TEMP TABLE reserved_ids(id TEXT PRIMARY KEY)`
    yield* sql`INSERT INTO reserved_ids VALUES(${choice})`
    yield* sql`CREATE TEMP TRIGGER protect_review_id BEFORE INSERT ON messages
      WHEN NEW.id IN (SELECT id FROM reserved_ids) BEGIN SELECT RAISE(ABORT, 'review constraint'); END`
    const separate = yield* stateAtRest(ref)
    yield* Effect.promise(() => separate.setEnv("FIXTURE", choice, { type: "secret" }))
    const result = yield* Effect.promise(() => attempt(() => parent.injectMessage({ role: "user", content: "hello" })))
    expect(yield* sql`SELECT 1 FROM messages WHERE id IN (SELECT id FROM reserved_ids)`).toStrictEqual([])
    expect(result).toBe("HookFailed")
  }).pipe(Effect.provide(makeLayer(setup)))
})
