import { type AttachmentRef, defineHook, defineTool, type ThreadState, type ToolAttachment } from "@standardagents/spec"
import { describe, expect, it } from "vitest"
import type { RuntimeSession } from "#conformance/RuntimeDriver.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { raceGate } from "#conformance/scenarios/direct-execution/fixtures.ts"
import { firstToolResult, gate, holding, ok, type Setup, using } from "#conformance/scenarios/harness.ts"
import { spindleDriver } from "#runtime/test/spindle-driver.ts"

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

async function storedResult(session: RuntimeSession, thread: string) {
  expect(await session.send(thread, "go")).toMatchObject({ status: "idle" })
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
      expect(result.attachments ?? []).toEqual([])
    })
  })

  it("D1: a missing reference added by before_create_message rolls back the tool's pending file", async () => {
    let visits = 0
    const append = defineHook({
      id: "append",
      hook: "before_create_message",
      execute: async (_, message) => {
        if (message.role !== "tool") return message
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
      expect(result.attachments ?? []).toEqual([])
      expect(await (await session.state(thread)).findFiles("**")).toEqual({ paths: [] })
    })
  })

  it("D1: before_create_message cannot add a missing file to a model reply", async () => {
    const seen: (string | null)[] = []
    const attach = defineHook({
      id: "attach",
      hook: "before_create_message",
      execute: async (_, message) => {
        if (message.role !== "assistant") return message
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
      expect(seen).toEqual(["reply"])
      expect(outcome).toMatchObject({ status: "failed", error: { message: expect.stringContaining(missing.path) } })
      expect((await session.messages(thread)).map((message) => message.content)).toEqual(["go"])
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
      expect(await session.inspect(thread)).toMatchObject({ queue: [], messages: [], claim: null })
    })
  })

  it("D1: injectMessage rejects a hook-added reference to a missing file", async () => {
    await using(
      spindleDriver,
      { provider: new ScriptedProvider([]), ...attachOnInjection([missing]) },
      async (session, thread) => {
        await expect(inject(await session.state(thread))).rejects.toMatchObject(refusal(missing.path))
        expect(await session.messages(thread)).toEqual([])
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
        expect(await session.messages(thread)).toEqual([])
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
      expect(inserted.attachments).toEqual(expected)
      expect((await state.getMessage(inserted.id))?.attachments).toEqual(expected)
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
        expect(JSON.parse(queued.payload).attachments).toEqual([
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
      expect(await state.statFile(ref.path)).toBeNull()
      const edited = await state.updateMessage(original.id, { content: "Revised report" })
      expect(edited).toMatchObject({ content: "Revised report", attachments: [ref] })
      expect(await state.getMessage(original.id)).toEqual(edited)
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
      expect(await sending).toMatchObject({ status: "idle" })
      const delivered = (await session.messages(thread)).find((message) => message.content === "see the graph")
      expect(delivered?.attachments).toEqual([actual])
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
        expect(result.attachments?.map((ref) => ref.mimeType)).toEqual(["application/octet-stream"])
        expect(holding([await session.messages(thread), provider.requests], secret)).toEqual([])
      },
      { instanceEnv: { MARK: secret } },
    )
  })
})
