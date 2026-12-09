import { defineHook, defineTool } from "@standardagents/spec"
import type { AttachmentRef, ThreadState, ToolAttachment } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { describe, expect, it } from "vitest"
import type { RuntimeSession } from "#conformance/RuntimeDriver.ts"
import { raceGate } from "#conformance/scenarios/direct-execution/fixtures.ts"
import { firstToolResult, gate, holding, ok, project, using } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { registryOf, spindleDriver } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const missing: AttachmentRef = {
  type: "file",
  path: "/report",
  id: "old-version",
  size: 90,
  mimeType: "text/plain",
  name: "quarterly report",
  description: "For the reviewer",
}
const refusal = (path: string) => ({ _tag: "FileRefused", message: expect.stringContaining(path) })
const sample = { name: "graph.png", data: "eA==", mimeType: "image/png", width: 3, height: 4 }
const callReport = { toolCalls: [{ id: "report-call", name: "report", arguments: {} }] }
const toolSetup = (attachments: (AttachmentRef | ToolAttachment)[], extra: Partial<Setup> = {}): Setup => ({
  provider: new ScriptedProvider([callReport, { text: "done" }]),
  tools: {
    report: defineTool({
      description: "Return a report",
      execute: async () => ({ ...ok("Report ready"), attachments }),
    }),
  },
  ...extra,
})
const attachOnInjection = (attachments: AttachmentRef[]) => ({
  hooks: [
    defineHook({
      id: "attach",
      hook: "before_create_message",
      execute: async (_, message) => (message.content === "attach here" ? { ...message, attachments } : message),
    }),
  ],
  agent: { hooks: ["attach"] },
})
const inject = (state: ThreadState) => state.injectMessage({ role: "user", content: "attach here" })

const storedResult = async (session: RuntimeSession, thread: string) => {
  await expect(session.send(thread, "go")).resolves.toMatchObject({ status: "idle" })
  const message = firstToolResult(await session.messages(thread))
  expect.assert(message, "expected a stored tool result")
  return message
}

describe("Stored attachment references", () => {
  it("D1: a tool result naming a missing file becomes an error result", async () => {
    await using(spindleDriver, toolSetup([missing]), async (session, thread) => {
      const result = await storedResult(session, thread)
      expect(result.tool_status).toBe("error")
      expect(result.content).toContain("Report ready")
      expect(result.content).toContain(missing.path)
      expect(result.attachments ?? []).toStrictEqual([])
    })
  })

  it("D1: a missing reference added by before_create_message rolls back the tool's pending file", async () => {
    let visits = 0
    const append = defineHook({
      id: "append",
      hook: "before_create_message",
      execute: async (_, message) => {
        if (message.role !== "tool") {
          return message
        }
        visits++
        return { ...message, attachments: [...(message.attachments ?? []), missing] }
      },
    })
    const setup = toolSetup([sample], { hooks: [append], prompt: { hooks: ["append"] } })
    await using(spindleDriver, setup, async (session, thread) => {
      const result = await storedResult(session, thread)
      expect(visits).toBe(1)
      expect(result.tool_status).toBe("error")
      expect(result.content).toContain("Report ready")
      expect(result.content).toContain(missing.path)
      expect(result.attachments ?? []).toStrictEqual([])
      await expect((await session.state(thread)).findFiles("**")).resolves.toStrictEqual({ paths: [] })
    })
  })

  it("D1: before_create_message cannot add a missing file to a model reply", async () => {
    const seen: (string | null)[] = []
    const attach = defineHook({
      id: "attach",
      hook: "before_create_message",
      execute: async (_, message) => {
        if (message.role !== "assistant") {
          return message
        }
        seen.push(message.content)
        return { ...message, attachments: [missing] }
      },
    })
    const setup = {
      provider: new ScriptedProvider([{ text: "reply" }]),
      hooks: [attach],
      prompt: { hooks: ["attach"] },
    }
    await using(spindleDriver, setup, async (session, thread) => {
      const outcome = await session.send(thread, "go")
      expect(seen).toStrictEqual(["reply"])
      expect(outcome).toMatchObject({ status: "failed", error: { message: expect.stringContaining(missing.path) } })
      expect((await session.messages(thread)).map((message) => message.content)).toStrictEqual(["go"])
    })
  })

  it("D1: same-thread queueMessage refuses a path found only in another thread", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const other = await session.state(await session.createThread("assistant"))
      await other.writeFile(missing.path, "x", "text/plain")
      const state = await session.state(thread)
      await expect(
        state.queueMessage({ role: "assistant", content: "report", attachments: [missing] }),
      ).rejects.toMatchObject(refusal(missing.path))
      await expect(session.inspect(thread)).resolves.toMatchObject({ queue: [], messages: [], claim: null })
    })
  })

  it("D1: injectMessage rejects a hook-added reference to a missing file", async () => {
    await using(
      spindleDriver,
      { provider: new ScriptedProvider([]), ...attachOnInjection([missing]) },
      async (session, thread) => {
        await expect(inject(await session.state(thread))).rejects.toMatchObject(refusal(missing.path))
        await expect(session.messages(thread)).resolves.toStrictEqual([])
      },
    )
  })

  it("D1: an existing directory cannot be attached as a file", async () => {
    await using(
      spindleDriver,
      { provider: new ScriptedProvider([]), ...attachOnInjection([missing]) },
      async (session, thread) => {
        const state = await session.state(thread)
        await state.mkdirFile(missing.path)
        await expect(inject(state)).rejects.toMatchObject(refusal(missing.path))
        await expect(session.messages(thread)).resolves.toStrictEqual([])
      },
    )
  })

  it("D1: a new reference takes the stored file's facts and keeps the writer's labels", async () => {
    const submitted: AttachmentRef[] = []
    await using(spindleDriver, toolSetup([sample], attachOnInjection(submitted)), async (session, thread) => {
      const [actual] = (await storedResult(session, thread)).attachments ?? []
      expect.assert(actual)
      const stale = { ...missing, path: actual.path, width: 13, height: 17 }
      submitted.push(stale)
      const state = await session.state(thread)
      const inserted = await inject(state)
      const expected = [{ ...actual, name: stale.name, description: stale.description }]
      expect(inserted.attachments).toStrictEqual(expected)
      expect((await state.getMessage(inserted.id))?.attachments).toStrictEqual(expected)
    })
  })

  it("D1: queueMessage stores the file's facts before delivery", async () => {
    const entered = gate()
    const release = gate()
    const provider = new ScriptedProvider([
      callReport,
      async () => {
        entered.release()
        await release.opened
        return { text: "done" }
      },
    ])
    const textFile = { name: "notes.txt", data: "eA==", mimeType: "text/plain" }
    await using(spindleDriver, toolSetup([textFile], { provider }), async (session, thread) => {
      const sending = session.send(thread, "go")
      try {
        await raceGate(entered.opened, sending, "reading the queue before delivery")
        const [actual] = firstToolResult(await session.messages(thread))?.attachments ?? []
        expect.assert(actual)
        const stale = { ...missing, path: actual.path, mimeType: "image/png", width: 13, height: 17 }
        const state = await session.state(thread)
        await state.queueMessage({ role: "assistant", content: "notes", attachments: [stale] })
        const [queued] = (await session.inspect(thread)).queue
        expect.assert(queued)
        expect(JSON.parse(queued.payload).attachments).toStrictEqual([
          { ...actual, name: stale.name, description: stale.description },
        ])
      } finally {
        release.release()
        await sending
      }
    })
  })

  it("D1: updateMessage keeps a deleted file's reference and a new message cannot reuse it", async () => {
    const reused: AttachmentRef[] = []
    await using(spindleDriver, toolSetup([sample], attachOnInjection(reused)), async (session, thread) => {
      const original = await storedResult(session, thread)
      const [ref] = original.attachments ?? []
      expect.assert(ref)
      reused.push(ref)
      const state = await session.state(thread)
      await state.unlinkFile(ref.path)
      await expect(state.statFile(ref.path)).resolves.toBeNull()
      const edited = await state.updateMessage(original.id, { content: "Revised report" })
      expect(edited).toMatchObject({ content: "Revised report", attachments: [ref] })
      await expect(state.getMessage(original.id)).resolves.toStrictEqual(edited)
      await expect(inject(state)).rejects.toMatchObject(refusal(ref.path))
      expect((await session.messages(thread)).some((message) => message.content === "attach here")).toBe(false)
    })
  })

  it("D1: a queued message is delivered with its stored reference after its file is deleted", async () => {
    const entered = gate()
    const release = gate()
    const provider = new ScriptedProvider([
      callReport,
      async () => {
        entered.release()
        await release.opened
        return { text: "done" }
      },
      { text: "seen" },
    ])
    await using(spindleDriver, toolSetup([sample], { provider }), async (session, thread) => {
      const sending = session.send(thread, "go")
      let actual: AttachmentRef | undefined
      try {
        await raceGate(entered.opened, sending, "queueing before delivery")
        ;[actual] = firstToolResult(await session.messages(thread))?.attachments ?? []
        expect.assert(actual)
        const state = await session.state(thread)
        await state.queueMessage({ role: "user", content: "see the graph", attachments: [actual] })
        await state.unlinkFile(actual.path)
      } finally {
        release.release()
      }
      await expect(sending).resolves.toMatchObject({ status: "idle" })
      const delivered = (await session.messages(thread)).find((message) => message.content === "see the graph")
      expect(delivered?.attachments).toStrictEqual([actual])
    })
  })

  it("D1: a file whose MIME type holds a secret is attached as application/octet-stream", async () => {
    const secret = "mime-secret-4417"
    const report = defineTool({
      description: "Write and return a report",
      variables: [{ name: "MARK", type: "secret", required: true, description: "A secret" }],
      execute: async (state: ThreadState) => {
        await state.writeFile(missing.path, "x", `text/${await state.env("MARK")}`)
        return { ...ok("Report ready"), attachments: [missing] }
      },
    })
    const provider = new ScriptedProvider([callReport, { text: "done" }])
    await using(
      spindleDriver,
      { provider, tools: { report } },
      async (session, thread) => {
        const result = await storedResult(session, thread)
        expect(result.attachments?.map((ref) => ref.mimeType)).toStrictEqual(["application/octet-stream"])
        expect(holding([await session.messages(thread), provider.requests], secret)).toStrictEqual([])
      },
      { instanceEnv: { MARK: secret } },
    )
  })

  // F2: what the store keeps is what the secret checks read, on every path that stores a reference.
  const secretDir = "/private-archive"
  const secretNote = "because a stored path may not hold a secret value"
  const heldRun = () => {
    const entered = gate()
    const release = gate()
    const provider = new ScriptedProvider([
      async () => {
        entered.release()
        await release.opened
        return { text: "first" }
      },
      { text: "second" },
    ])
    return { entered, release, provider }
  }

  it("F2: a tool's relative path is checked for a secret in the canonical form the store keeps", async () => {
    const report = defineTool({
      description: "Write and return a report",
      variables: [{ name: "MARK", type: "secret", required: true, description: "A secret" }],
      execute: async (state: ThreadState) => {
        const dir = await state.env("MARK")
        expect.assert(dir)
        await state.writeFile(`${dir}/report.txt`, "x", "text/plain")
        return { ...ok("Report ready"), attachments: [{ ...missing, path: `${dir.slice(1)}/report.txt` }] }
      },
    })
    const provider = new ScriptedProvider([callReport, { text: "done" }])
    await using(
      spindleDriver,
      { provider, tools: { report } },
      async (session, thread) => {
        const result = await storedResult(session, thread)
        expect(result.tool_status).toBe("success")
        expect(result.attachments ?? []).toStrictEqual([])
        expect(result.content).toContain(secretNote)
        expect(holding([await session.messages(thread), provider.requests], secretDir)).toStrictEqual([])
      },
      { instanceEnv: { MARK: secretDir } },
    )
  })

  it("F2: queueMessage checks a relative path in the canonical form before the queue row stores it", async () => {
    const { entered, release, provider } = heldRun()
    await using(spindleDriver, { provider }, async (session, thread) => {
      const state = await session.state(thread)
      await state.setEnv("MARK", secretDir, { type: "secret" })
      await state.writeFile(`${secretDir}/report.txt`, "x", "text/plain")
      const sending = session.send(thread, "go")
      try {
        await raceGate(entered.opened, sending, "queueing before delivery")
        const relative = { ...missing, path: "private-archive/report.txt" }
        await state.queueMessage({ role: "user", content: "read it", attachments: [relative] })
        const [queued] = (await session.inspect(thread)).queue
        expect.assert(queued)
        expect(queued.payload).not.toContain(secretDir)
        expect(JSON.parse(queued.payload).content).toContain(secretNote)
      } finally {
        release.release()
        await sending
      }
    })
  })

  it("F2: a human send stores the MIME type of the file it names redacted with the live set", async () => {
    const { entered, release, provider } = heldRun()
    const admitted = gate()
    const secret = "mime-secret-4417"
    await using(spindleDriver, { provider }, async (session, thread) => {
      const state = await session.state(thread)
      await state.writeFile(missing.path, "x", `text/${secret}`)
      const busy = session.send(thread, "go")
      await raceGate(entered.opened, busy, "sending while the run is busy")
      const options = {
        retries: 0,
        attachments: [missing],
        secrets: new Set([secret]),
        onAdmitted: () => admitted.release(),
      }
      const queued = session.send(thread, "read it", options)
      try {
        await Promise.race([admitted.opened, queued])
        const [entry] = (await session.inspect(thread)).queue
        expect.assert(entry)
        expect(entry.payload).not.toContain(secret)
        expect(JSON.parse(entry.payload).attachments).toMatchObject([{ mimeType: "application/octet-stream" }])
      } finally {
        release.release()
        await Promise.all([queued, busy])
      }
    })
  })

  it("F2: delivery checks a queued reference's path with the set it has learned since", async () => {
    const { entered, release, provider } = heldRun()
    await using(spindleDriver, { provider }, async (session, thread) => {
      const state = await session.state(thread)
      const archived = { ...missing, path: `${secretDir}/report.txt` }
      await state.writeFile(archived.path, "x", "text/plain")
      const sending = session.send(thread, "go")
      try {
        await raceGate(entered.opened, sending, "queueing before delivery")
        await state.queueMessage({ role: "user", content: "read it", attachments: [archived] })
        await state.setEnv("MARK", secretDir, { type: "secret" })
      } finally {
        release.release()
      }
      await expect(sending).resolves.toMatchObject({ status: "idle" })
      const delivered = (await session.messages(thread)).find((message) => message.content?.startsWith("read it"))
      expect.assert(delivered, "expected the queued message to be delivered")
      expect(delivered.attachments ?? []).toStrictEqual([])
      expect(delivered.content).toContain(secretNote)
    })
  })

  it("F5: a retained handle's queueMessage is checked with what another handle classified since", async () => {
    const { entered, release, provider } = heldRun()
    const secret = "stale-mime-993da845"
    await using(spindleDriver, { provider }, async (session, thread) => {
      const writer = await session.state(thread)
      const owner = await session.state(thread)
      const sending = session.send(thread, "go")
      try {
        await raceGate(entered.opened, sending, "queueing before delivery")
        await owner.setEnv("MIME", secret, { type: "secret" })
        await owner.setEnv("MARK", secretDir, { type: "secret" })
        await owner.writeFile(missing.path, "x", `text/${secret}`)
        await owner.writeFile(`${secretDir}/report.txt`, "x", "text/plain")
        const relative = { ...missing, path: "private-archive/report.txt" }
        await writer.queueMessage({ role: "user", content: "read it", attachments: [missing, relative] })
        const [queued] = (await session.inspect(thread)).queue
        expect.assert(queued)
        expect(queued.payload).not.toContain(secret)
        expect(queued.payload).not.toContain(secretDir)
        const refs: AttachmentRef[] = JSON.parse(queued.payload).attachments
        expect(refs.map(({ path, mimeType }) => ({ path, mimeType }))).toStrictEqual([
          { path: missing.path, mimeType: "application/octet-stream" },
        ])
      } finally {
        release.release()
        await sending
      }
    })
  })

  it("F5: a human send without its own set checks references with the supervisor's default secrets", () => {
    const secret = "default-mime-5e8af31b"
    const registry = registryOf(project({ provider: new ScriptedProvider([{ text: "done" }]) }))
    const supervisor = Layer.provideMerge(supervisorLayer({ secrets: new Set([secret]) }), inMemory)
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateAtRest(id)
      yield* Effect.promise(() => state.writeFile(missing.path, "x", `text/${secret}`))
      // The queue row is gone once delivered, so a trigger keeps what the admission stored.
      const sql = yield* SqlClient
      yield* sql`CREATE TEMP TABLE queued (payload TEXT)`
      yield* sql`CREATE TEMP TRIGGER keep AFTER INSERT ON queue BEGIN INSERT INTO queued VALUES (NEW.payload); END`
      yield* (yield* ThreadSupervisor).send(id, "read it", { attachments: [missing] })
      const [row] = yield* sql<{ payload: string }>`SELECT payload FROM queued`
      expect.assert(row, "expected the send to be queued")
      expect(row.payload).not.toContain(secret)
      expect(JSON.parse(row.payload).attachments).toMatchObject([{ mimeType: "application/octet-stream" }])
    }).pipe(Effect.provide(Layer.merge(registry, supervisor)), Effect.runPromise)
  })

  it("F3: a queued reference whose label became secret before delivery is still the stored one", async () => {
    const { entered, release, provider } = heldRun()
    await using(spindleDriver, { provider }, async (session, thread) => {
      const state = await session.state(thread)
      await state.writeFile(missing.path, "x", "text/plain")
      const sending = session.send(thread, "go")
      try {
        await raceGate(entered.opened, sending, "queueing before delivery")
        await state.queueMessage({ role: "user", content: "read it", attachments: [missing] })
        await state.setEnv("LABEL", missing.name, { type: "secret" })
        await state.unlinkFile(missing.path)
      } finally {
        release.release()
      }
      await expect(sending).resolves.toMatchObject({ status: "idle" })
      const delivered = (await session.messages(thread)).find((message) => message.content?.startsWith("read it"))
      expect.assert(delivered, "expected the queued message to be delivered")
      expect(delivered.attachments ?? []).toMatchObject([{ path: missing.path }])
      expect(JSON.stringify(delivered.attachments)).not.toContain(missing.name)
    })
  })

  it("F3: a stored reference exempts one identical copy, so a delivery hook's duplicate is checked", async () => {
    const duplicate = defineHook({
      id: "duplicate",
      hook: "before_create_message",
      execute: async (state, message) => {
        if (message.content !== "duplicate") {
          return message
        }
        await state.unlinkFile(missing.path)
        const refs = message.attachments ?? []
        return { ...message, attachments: [...refs, ...refs] }
      },
    })
    const setup = {
      provider: new ScriptedProvider([{ text: "done" }]),
      agent: { hooks: ["duplicate"] },
      hooks: [duplicate],
    }
    await using(spindleDriver, setup, async (session, thread) => {
      const state = await session.state(thread)
      await state.writeFile(missing.path, "x", "text/plain")
      await state.queueMessage({ role: "user", content: "duplicate", attachments: [missing] })
      await session.settled(thread)
      const snapshot = await session.inspect(thread)
      expect(snapshot.status).toMatchObject({ state: "failed" })
      expect(snapshot.messages).toStrictEqual([])
      expect(snapshot.queue).toHaveLength(1)
    })
  })
})
