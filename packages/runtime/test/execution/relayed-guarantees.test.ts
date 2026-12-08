import { expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, definePrompt, defineTool } from "@standardagents/spec"
import type { AttachmentRef, Message, ThreadState } from "@standardagents/spec"
import { Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { classify, family, recordAdmissions } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, settled, toolCall, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"
import { plainSelect } from "#runtime/test/store/env-rows.ts"

it.effect("control C36: classifying the update id during its before hook preserves the row", () => {
  const entered = gate()
  const release = gate()
  const before = defineHook({
    id: "pause",
    hook: "before_update_message",
    execute: async (_s, _id, patch) => {
      entered.release()
      await release.opened
      return patch
    },
  })
  const { setup } = treeSetup({}, { hooks: [before] })
  return Effect.gen(function* () {
    const { live, own, id } = yield* family
    const [protectedRow, ordinaryRow] = yield* Effect.promise(
      async () =>
        [
          await own.injectMessage({ role: "user", content: "original" }),
          await own.injectMessage({ role: "user", content: "ordinary" }),
        ] as const
    )
    const separate = yield* stateAtRest(id)
    const update = attempt(() => live.updateMessage(protectedRow.id, { content: "edited" }))
    try {
      yield* Effect.promise(() => reached(entered, update, "before update"))
      yield* Effect.promise(() => classify(separate, protectedRow.id))
    } finally {
      release.release()
    }
    expect(yield* Effect.promise(() => update)).toBe("SecretInValue")
    expect(yield* Effect.promise(() => own.getMessage(protectedRow.id))).toStrictEqual(protectedRow)
    expect(yield* Effect.promise(() => live.updateMessage(ordinaryRow.id, { content: "edited" }))).toMatchObject({
      content: "edited",
    })
  }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["pause"] }))))
})

for (const member of ["insert", "update"] as const) {
  it.effect(`control C38: ${member} acknowledges the committed row after the hook edits its argument`, () => {
    let observed = 0
    const label = "published heading"
    const change = async (s: ThreadState, m: Message) => {
      if (m.content !== label) {
        return
      }
      observed++
      await s.setEnv("HEADING", label, { type: "secret" })
      m.content = "hook's copy"
    }
    const after =
      member === "insert"
        ? defineHook({ id: "change", hook: "after_create_message", execute: change })
        : defineHook({ id: "change", hook: "after_update_message", execute: change })
    const { setup } = treeSetup({}, { hooks: [after] })
    return Effect.gen(function* () {
      const { live, own, ref } = yield* family
      const message = yield* Effect.promise(async () => {
        if (member === "insert") {
          return live.injectMessage({ role: "assistant", content: label })
        }
        const previous = await own.injectMessage({ role: "assistant", content: "before" })
        return live.updateMessage(previous.id, { content: label })
      })
      expect(observed).toBe(1)
      const sql = yield* SqlClient
      expect(yield* sql`SELECT content FROM messages WHERE thread_id=${ref} AND id=${message.id}`).toEqual([
        { content: label },
      ])
      expect(message).toStrictEqual(yield* Effect.promise(() => own.getMessage(message.id)))
    }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["change"] }))))
  })
}

for (const hooks of [true, false]) {
  for (const reason of ["terminated", "classified id"] as const) {
    it.effect(
      `control C40: an update refused for ${reason} skips setup ${hooks ? "with" : "without"} message hooks`,
      () => {
        let defaults = 0
        let entries = 0
        const sibling = defineTool({
          description: "Has an authored default",
          args: z.object({
            heading: z.string().default(() => {
              defaults++
              return "Untitled"
            }),
          }),
          execute: async () => ok("ok"),
        })
        const before = defineHook({
          id: "observe",
          hook: "before_update_message",
          execute: async (_s, _id, patch) => {
            entries++
            return patch
          },
        })
        const { setup } = treeSetup({}, { tools: { sibling }, hooks: [before] })
        return Effect.gen(function* () {
          const { root, live, own } = yield* family
          const message = yield* Effect.promise(() => own.injectMessage({ role: "user", content: "original" }))
          defaults = 0
          expect(yield* Effect.promise(() => live.updateMessage(message.id, { content: "on time" }))).toMatchObject({
            content: "on time",
          })
          expect(entries).toBe(hooks ? 1 : 0)
          if (reason === "terminated") {
            yield* Effect.promise(() => own.terminate())
          } else {
            yield* Effect.promise(() => classify(root, message.id))
          }
          defaults = 0
          entries = 0
          const refusal = yield* Effect.promise(() =>
            attempt(() => live.updateMessage(message.id, { content: "late" }))
          )
          expect({ refusal, defaults, entries }).toStrictEqual({
            refusal: reason === "terminated" ? "ThreadTerminated" : "SecretInValue",
            defaults: 0,
            entries: 0,
          })
          expect(yield* Effect.promise(() => own.getMessage(message.id))).toMatchObject({ content: "on time" })
        }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: hooks ? ["observe"] : [] }))))
      }
    )
  }
}

it.effect("C40: hold and waiting notices name the relayed member and target thread", () => {
  const entered = gate()
  const release = gate()
  const held = Promise.withResolvers<string>()
  const waiting = Promise.withResolvers<string | undefined>()
  const reportTitle = defineTool({
    description: "Read a title",
    execute: async () => {
      entered.release()
      await release.opened
      return ok("report")
    },
  })
  const relay = defineTool({
    description: "Start the child report",
    execute: async (s) => {
      const child = await firstChild(s)
      const report = attempt(() => child.invokeTool("reportTitle", {}))
      await reached(entered, report, "child report")
      return ok("started")
    },
  })
  const { layer } = treeSetup(
    { byModel: { lead: { responses: [{ toolCalls: [toolCall("relay")] }, { text: "complete" }, { text: "next" }] } } },
    { tools: { relay, reportTitle } }
  )
  return Effect.gen(function* () {
    const { id, ref } = yield* family
    const supervisor = yield* ThreadSupervisor
    const first = yield* Effect.forkChild(
      supervisor.send(id, "run report", { onHold: (label) => Effect.sync(() => held.resolve(label)) })
    )
    let holdLabel: string
    let waitingLabel: string | undefined
    try {
      holdLabel = yield* Effect.promise(() => held.promise)
      const second = yield* Effect.forkChild(
        supervisor.send(id, "next", {
          onWaiting: (holder) =>
            Effect.sync(() => waiting.resolve(holder.kind === "local" ? holder.operation : undefined)),
        })
      )
      waitingLabel = yield* Effect.promise(() => waiting.promise)
      release.release()
      yield* Fiber.join(second)
    } finally {
      release.release()
    }
    yield* Fiber.join(first)
    for (const label of [holdLabel, waitingLabel]) {
      expect(label).toContain(ref)
      expect(label).not.toContain("reportTitle")
      expect(label).toContain("invokeTool")
    }
  }).pipe(Effect.provide(layer))
})

for (const scenario of ["keeps", "drops", "recipient declaration"] as const) {
  const recipientDeclares = scenario === "recipient declaration"

  it.effect(
    recipientDeclares
      ? "C41: handoff refuses arguments classified only by its recipient"
      : `control C40: handoff checks the original arguments when its schema ${scenario} a field`,
    () => {
      const reading = gate()
      const proceed = gate()
      let armed = false
      let child = ""
      const args = z.object({ heading: z.string(), note: z.string().optional() })
      const recipient = defineAgent({
        name: "recipient",
        exposeAsTool: true,
        toolDescription: "Transfer",
        sideA: { prompt: "receive" },
        sideB: { human: true },
      })
      const receive = definePrompt({
        name: "receive",
        model: "asker",
        prompt: "Read the heading.",
        toolDescription: "Receive",
        variables: [
          {
            name: "RECIPIENT_LABEL",
            description: "A setting read while preparing this side",
            type: recipientDeclares ? "secret" : "text",
            required: false,
          },
        ],
        requiredSchema: scenario === "drops" ? args.overwrite(({ heading }) => ({ heading })) : args,
      })
      const stores = Layer.effect(
        ThreadStore,
        Effect.gen(function* stores() {
          const threads = yield* ThreadStore
          return {
            ...threads,
            getEnv: (...params: Parameters<typeof threads.getEnv>) => {
              if (!armed || params[0] !== child || params[1] !== "RECIPIENT_LABEL" || params[2]?.kind !== "flow") {
                return threads.getEnv(...params)
              }
              armed = false
              reading.release()
              return Effect.andThen(
                Effect.promise(() => proceed.opened),
                threads.getEnv(...params)
              )
            },
          }
        })
      ).pipe(Layer.provideMerge(inMemory))
      const { setup } = treeSetup()
      return Effect.gen(function* () {
        const { id, ref, live } = yield* family
        const separate = yield* stateAtRest(recipientDeclares ? ref : id)
        child = ref
        const before = yield* row(ref)
        const original = { heading: "report", note: "field-under-review" }
        armed = true
        const target = attempt(() => live.invokeTool("recipient", original))
        try {
          yield* Effect.promise(() => reached(reading, target, "recipient side configuration"))
          yield* Effect.promise(() =>
            recipientDeclares
              ? separate.setEnv("RECIPIENT_LABEL", original.note, { type: "text" })
              : classify(separate, original.note)
          )
        } finally {
          proceed.release()
        }
        const outcome = yield* Effect.promise(() => target)
        expect({ outcome, thread: yield* row(ref) }).toMatchObject({
          outcome: "SecretInArguments",
          thread: {
            arguments: before?.arguments,
            agent_id: before?.agent_id,
            flow_id: null,
            run_state: "idle",
            run_reason: "direct_tool",
          },
        })
        const accepted = { ...original, note: "public" }
        expect(yield* Effect.promise(() => live.invokeTool("recipient", accepted))).toMatchObject({ status: "success" })
        const committed = yield* row(ref)
        expect(committed?.agent_id).toBe("recipient")
        expect(JSON.parse(String(committed?.arguments))).toStrictEqual(accepted)
      }).pipe(
        Effect.provide(
          makeLayer(
            { ...setup, agents: [...(setup.agents ?? []), recipient], prompts: [...(setup.prompts ?? []), receive] },
            { stores }
          )
        )
      )
    }
  )
}

it.effect("C41: the caller receives text redacted with the dispatched function's own declaration", () => {
  const entered = gate()
  const finish = gate()
  const label = "dispatch sample"
  const report = defineTool({
    description: "Return the fixture report",
    variables: [{ name: "REPORT_LABEL", type: "secret", required: false, description: "Report label" }],
    execute: async () => {
      entered.release()
      await finish.opened
      return ok(`Report: ${label}`)
    },
  })
  const { setup } = treeSetup()
  // Register the function by name, independently of either agent's prompt tools.
  const layer = makeLayer({ ...setup, prompt: { tools: [] }, tools: { report } })
  return Effect.gen(function* () {
    const { live, own } = yield* family
    const result = live.invokeTool("report", {})
    try {
      yield* Effect.promise(() => reached(entered, result, "dispatched report"))
      yield* Effect.promise(() => own.setEnv("REPORT_LABEL", label, { type: "text" }))
    } finally {
      finish.release()
    }
    expect(yield* Effect.promise(() => result)).toMatchObject({ status: "success", result: "Report: [redacted]" })
  }).pipe(Effect.provide(layer))
})

it.effect("control C43: a publication stays redacted after its only classified row rotates", () => {
  const returned = gate()
  const publish = gate()
  const published = gate()
  const receive = gate()
  const heading = "temporary classification"
  const report = defineTool({ description: "Return a heading", execute: async () => ok(heading) })
  const stores = Layer.effect(
    RunStore,
    Effect.gen(function* stores() {
      const runs = yield* RunStore
      return {
        ...runs,
        returnResult: (...args: Parameters<typeof runs.returnResult>) =>
          Effect.gen(function* returnResult() {
            returned.release()
            yield* Effect.promise(() => publish.opened)
            const result = yield* runs.returnResult(...args)
            published.release()
            yield* Effect.promise(() => receive.opened)
            return result
          }),
      }
    })
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { id, live } = yield* family
    const separate = yield* stateAtRest(id)
    const pending = live.invokeTool("report", {})
    try {
      yield* Effect.promise(() => reached(returned, pending, "tool returned"))
      yield* Effect.promise(() => classify(separate, heading))
      publish.release()
      yield* Effect.promise(() => reached(published, pending, "result published"))
      yield* Effect.promise(() => classify(separate, "replacement value"))
      const sql = yield* SqlClient
      expect(yield* plainSelect(sql, ["value"], (r) => r.thread_id === id && r.name === "WRITER_TOKEN")).toStrictEqual([
        { value: "replacement value" },
      ])
    } finally {
      publish.release()
      receive.release()
    }
    expect(yield* Effect.promise(() => pending)).toStrictEqual(ok("[redacted]"))
    const root = yield* stateAtRest(id)
    const child = yield* Effect.promise(() => firstChild(root))
    expect(yield* Effect.promise(() => child.invokeTool("report", {}))).toStrictEqual(ok(heading))
  }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { report } }).setup, { stores })))
})

it.effect("C43: expiring the caller after publication keeps exactly one committed copy", () => {
  const copied = gate()
  const receive = gate()
  let receipt: Promise<string> | undefined
  let ref: AttachmentRef
  const report = defineTool({
    description: "Return a versioned report",
    execute: async () => ({ ...ok("done"), attachments: [ref] }),
  })
  const fire = defineHook({
    id: "fire",
    hook: "before_create_message",
    execute: async (s, m) => {
      receipt = attempt(async () => (await firstChild(s)).invokeTool("report", {}))
      await reached(copied, receipt, "copy published")
      return m
    },
  })
  const stores = Layer.effect(
    RunStore,
    Effect.gen(function* stores() {
      const runs = yield* RunStore
      return {
        ...runs,
        returnResult: (...args: Parameters<typeof runs.returnResult>) =>
          Effect.tap(runs.returnResult(...args), () =>
            Effect.promise(() => {
              copied.release()
              return receive.opened
            })
          ),
      }
    })
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { id, ref: child, root, own } = yield* family
    yield* Effect.promise(() => own.writeFile("/report", "report", "text/plain"))
    ref = yield* FileStore.use((files) => files.attachmentRef(child, parseFilePath("/report"), external))
    const sql = yield* SqlClient
    const copies = sql<{
      path: string
      content_id: string
    }>`SELECT path,content_id FROM files WHERE thread_id=${id} AND path LIKE '/attachments/%'`
    const write = root.injectMessage({ role: "user", content: "submit" })
    let committed: readonly { path: string; content_id: string }[]
    try {
      yield* Effect.promise(() => write)
      committed = yield* copies
      expect(committed).toEqual([{ path: expect.stringMatching(/^\/attachments\//), content_id: ref.id }])
    } finally {
      receive.release()
    }
    expect.assert(receipt)
    const outcome = yield* Effect.promise(() => Promise.resolve(receipt))
    expect(yield* copies).toStrictEqual(committed)
    expect(yield* row(child)).toMatchObject({ run_state: "idle", run_reason: "direct_tool", flow_id: null })
    expect(outcome).toBe("HandleExpired")
  }).pipe(
    Effect.provide(
      makeLayer(treeSetup({}, { agent: { hooks: ["fire"] }, hooks: [fire], tools: { report } }).setup, { stores })
    )
  )
})

for (const operation of ["schema default", "no schema", "create-as-continuation", "subagent_message"] as const) {
  it.effect(
    `${operation === "subagent_message" ? "control " : ""}C40: ${operation} projects the stored child rows at admission`,
    () => {
      const heading = "sample chapter"
      const awaitingAdmission = gate()
      const release = gate()
      let armed = false
      let destinationId = ""
      const pause = <A, E, R>(write: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          if (!armed) {
            return write
          }
          armed = false
          awaitingAdmission.release()
          return Effect.andThen(
            Effect.promise(() => release.opened),
            write
          )
        })
      const stores = Layer.effect(
        SubagentStore,
        Effect.gen(function* stores() {
          const store = yield* SubagentStore
          return {
            ...store,
            create: <E, R>(...args: Parameters<typeof store.create<E, R>>) =>
              operation === "subagent_message" ? store.create(...args) : pause(store.create(...args)),
            get: (...args: Parameters<typeof store.get>) =>
              operation === "subagent_message" && args[1] === destinationId
                ? pause(store.get(...args))
                : store.get(...args),
          }
        })
      ).pipe(Layer.provideMerge(inMemory))
      const blocking = operation === "create-as-continuation"
      const answer = defineHandler({
        execute: async (s) => {
          await s.stopSession({ result: "done" })
        },
      })
      const { setup } = treeSetup({}, { handlers: { answer } })
      const agents = (setup.agents ?? []).map((agent) => {
        if (agent.name === "asker") {
          return defineAgent({
            ...agent,
            sideA: {
              prompt: "asker",
              subagents: [
                {
                  agent: "notes",
                  initUserMessageProperty: "topic",
                  parentCommunication: "explicit",
                  ...(blocking && { blocking: true, maxInstances: 1 }),
                },
              ],
            },
          })
        }
        if (agent.name === "notes") {
          return defineAgent({ ...agent, title: heading, ...(blocking && { sideA: { handler: "answer" } }) })
        }
        return agent
      })
      const prompts = (setup.prompts ?? []).map((p) =>
        p.name === "notes" && operation === "schema default"
          ? definePrompt({ ...p, requiredSchema: z.object({ topic: z.string().default(heading) }) })
          : p
      )
      return Effect.gen(function* () {
        const { live, ref } = yield* family
        const target = yield* stateAtRest(ref)
        const sql = yield* SqlClient
        const records = yield* recordAdmissions
        const children = sql<{ reference: string; title: string; creation_arguments: string }>`
        SELECT s.reference,s.title,t.creation_arguments FROM subagents s JOIN threads t ON t.id=s.reference
        WHERE t.parent_id=${ref} ORDER BY t.rowid`
        const create = (name: string, args: Record<string, string>) =>
          live.invokeTool("subagent_create", { agent: "notes", name, arguments: args })
        const first = yield* Effect.promise(() => create("first", { topic: "first chapter" }))
        expect(first, first.error).toMatchObject({ status: "success" })
        const [existing] = yield* children
        expect.assert(existing)
        yield* settled(existing.reference)
        expect(JSON.parse(existing.creation_arguments)).toStrictEqual({ topic: "first chapter" })
        destinationId = existing.reference
        armed = true
        const pending =
          operation === "subagent_message"
            ? live.invokeTool("subagent_message", { agent: "notes", reference: existing.reference, content: heading })
            : create("next", operation === "schema default" ? {} : { topic: heading })
        try {
          yield* Effect.promise(() => reached(awaitingAdmission, pending, operation))
          yield* Effect.promise(() => classify(target, heading))
        } finally {
          release.release()
        }
        const result = yield* Effect.promise(() => pending)
        expect(result, result.error).toMatchObject({ status: "success" })
        const rows = yield* children
        const continuation = blocking || operation === "subagent_message"
        expect(rows).toHaveLength(continuation ? 1 : 2)
        const destination = rows.at(-1)
        expect.assert(destination)
        yield* settled(destination.reference)
        const admissions = (yield* records(destination.reference))
          .filter((r) => r.kind === "message")
          .map((r) => JSON.parse(r.payload))
        expect(admissions.at(-1)).toMatchObject({ content: "[redacted]" })
        if (continuation) {
          expect(destination).toStrictEqual(existing)
          expect(admissions).toHaveLength(2)
        } else {
          expect(JSON.parse(destination.creation_arguments)).toStrictEqual({ topic: "[redacted]" })
          expect(destination.title).toBe("[redacted]")
          expect(admissions).toHaveLength(1)
        }
      }).pipe(Effect.provide(makeLayer({ ...setup, agents, prompts }, { stores })))
    }
  )
}

for (const phase of ["before", "after"] as const) {
  it.effect(`control C38: reports the durable update when the caller aborts in the ${phase} hook`, () => {
    const entered = gate()
    const finish = gate()
    let messageId = ""
    let outcome: string | undefined
    let returned: string | null | undefined
    const pause = async () => {
      entered.release()
      await finish.opened
    }
    const hook =
      phase === "before"
        ? defineHook({
            id: "pause",
            hook: "before_update_message",
            execute: async (_, _id, patch) => {
              await pause()
              return patch
            },
          })
        : defineHook({
            id: "pause",
            hook: "after_update_message",
            execute: async () => {
              await pause()
            },
          })
    const relay = defineTool({
      description: "Update the child",
      execute: async (s) => {
        const target = await firstChild(s)
        outcome = await attempt(async () => {
          returned = (await target.updateMessage(messageId, { content: "new" })).content
        })
        return ok(outcome)
      },
    })
    const setup = withAgentHooks(treeSetup({}, { hooks: [hook], tools: { relay } }).setup, { asker: ["pause"] })
    return Effect.gen(function* () {
      const { root, own, id } = yield* family
      messageId = (yield* Effect.promise(() => own.injectMessage({ role: "user", content: "old" }))).id
      const outer = root.invokeTool("relay", {})
      try {
        yield* Effect.promise(() => reached(entered, outer, "update hook"))
        yield* ThreadSupervisor.use((s) => s.abort(id))
        yield* TestClock.adjust("1 millis")
        const stored = yield* Effect.promise(() => own.getMessage(messageId))
        expect({ outcome, returned, stored: stored?.content }).toStrictEqual(
          phase === "before"
            ? { outcome: "HandleExpired", returned: undefined, stored: "old" }
            : { outcome: "done", returned: "new", stored: "new" }
        )
      } finally {
        finish.release()
        yield* Effect.promise(() => outer)
      }
    }).pipe(Effect.provide(makeLayer(setup)))
  })
}
