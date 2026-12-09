import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineModel, definePrompt, defineTool } from "@standardagents/spec"
import type { AttachmentRef, Message, ThreadState } from "@standardagents/spec"
import { Effect, Layer, Result } from "effect"
import { Base64 } from "effect/encoding"
import { SqlClient } from "effect/sql/SqlClient"
import { png } from "#conformance/fixtures/files/png.ts"
import { ok, project, stubTool, using } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { selectImages } from "#runtime/execution/assemble.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { external } from "#runtime/store/model.ts"
import { groupsAreContiguous, lastHistory } from "#runtime/test/execution/image-assertions.ts"
import { registryOf, spindleDriver } from "#runtime/test/spindle-driver.ts"
import { storeAt, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const MiB = 1024 * 1024
const vision = { capabilities: { supportsImages: true } }
const pngBytes = () => Uint8Array.from(Result.getOrThrow(Base64.decode(png.data))).buffer
const image = (data = png.data, mediaType = png.mimeType) => ({ type: "image" as const, data, mediaType })
const text = (value: string) => ({ type: "text" as const, text: value })
const description = (ref: AttachmentRef) => `[Attachment ${ref.name} (${ref.mimeType}) at ${ref.path}]`
const caption = (body: string, ...refs: AttachmentRef[]) => [body, ...refs.map(description)].join("\n")
const call = (id: string, name: string) => ({ id, name, arguments: {} })
const lifted = (id: string, name: string, part = image()) => ({
  role: "user",
  content: [text(`[Images from tool call ${id} (${name})]`), part],
})
const done = { text: "done" }
const setup = (provider: ScriptedProvider, options: Partial<Setup> = {}): Setup => ({
  provider,
  model: vision,
  ...options,
  prompt: { includeChat: true, ...options.prompt },
})
const live = (fixture: Setup) =>
  Layer.merge(registryOf(project(fixture)), Layer.provideMerge(supervisorLayer(), storeAt(":memory:")))
const thread = Effect.gen(function* () {
  const { id } = yield* createThread("assistant")
  return { id, state: yield* stateAtRest(id) }
})
const write = (target: { id: string; state: ThreadState }, path: string, bytes = pngBytes(), mime = "image/png") =>
  Effect.gen(function* () {
    yield* Effect.promise(() => target.state.writeFile(path, bytes, mime))
    return yield* (yield* FileStore).attachmentRef(target.id, parseFilePath(path), external)
  })
const seed = (id: string, content: string, attachments: AttachmentRef[], role: "user" | "assistant" = "user") =>
  appendMessages(id, [{ role, content, attachments }])
const send = (id: string, content = "go") =>
  Effect.gen(function* () {
    const { outcome } = yield* sendMessage(id, content)
    expect(outcome).toMatchObject({ status: "idle" })
  })
const refOf = (rows: readonly Message[], callId: string) => {
  const ref = rows.find((m) => m.role === "tool" && m.tool_call_id === callId)?.attachments?.[0]
  expect.assert(ref, `expected a stored reference for ${callId}`)
  return ref
}
const identity = defineHook({ id: "identity", hook: "filter_messages", execute: async (_, rows) => rows })
// A tool that returns whatever references the test puts in the array.
const returning = (refs: AttachmentRef[]) =>
  defineTool({ description: "Return references", execute: async () => ({ ...ok("returned"), attachments: refs }) })
// Turn 1 calls the tool, so in turn 2 its result is past and hidden by includePastTools: false.
const pastResult = (provider: ScriptedProvider, refs: AttachmentRef[]) =>
  setup(provider, {
    tools: { returning: returning(refs) },
    hooks: [identity],
    prompt: { hooks: ["identity"], includePastTools: false },
  })

describe("Images in requests", () => {
  it.effect("rules 26–28: a user gets both file descriptions and the PNG's exact bytes", () => {
    const provider = new ScriptedProvider([done])
    return Effect.gen(function* () {
      const target = yield* thread
      const picture = yield* write(target, "/picture.png")
      const note = yield* write(target, "/note.txt", new TextEncoder().encode("note").buffer, "text/plain")
      yield* seed(target.id, "look", [picture, note])
      yield* send(target.id)
      expect(lastHistory(provider)).toStrictEqual([
        { role: "user", content: [text(caption("look", picture, note)), image()] },
        { role: "user", content: "go" },
      ])
    }).pipe(Effect.provide(live(setup(provider))))
  })

  for (const [name, model] of [
    ["absent capabilities", {}],
    ["deprecated vision", { capabilities: { vision: true } }],
  ] as const) {
    it.effect(`rule 26: ${name} sends only descriptions and preserves the stored reference`, () => {
      const provider = new ScriptedProvider([done])
      return Effect.gen(function* () {
        const target = yield* thread
        const ref = yield* write(target, "/picture.png")
        yield* seed(target.id, "look", [ref])
        yield* send(target.id)
        expect(lastHistory(provider)).toStrictEqual([
          { role: "user", content: caption("look", ref) },
          { role: "user", content: "go" },
        ])
        expect((yield* storedMessages(target.id)).messages[0]?.attachments).toStrictEqual([ref])
      }).pipe(Effect.provide(live(setup(provider, { model }))))
    })
  }

  for (const scenario of ["blind", "text", "old", "own", "eligible"] as const) {
    it.effect(`rule 30: ${scenario} reference with the files table unavailable`, () => {
      const provider = new ScriptedProvider([done])
      const fixture = setup(provider, {
        model: scenario === "blind" ? {} : vision,
        prompt: { recentImageThreshold: scenario === "old" ? 1 : 2 },
      })
      return Effect.gen(function* () {
        const target = yield* thread
        const ref = yield* write(target, "/file", pngBytes(), scenario === "text" ? "text/plain" : "image/png")
        yield* seed(target.id, "look", [ref], scenario === "own" ? "assistant" : "user")
        const sql = yield* SqlClient
        yield* sql`ALTER TABLE files RENAME TO files_hidden`
        const { outcome } = yield* sendMessage(target.id, "go")
        for (const req of provider.requests) {
          groupsAreContiguous(req.messages)
        }
        if (scenario === "eligible") {
          expect(outcome).toMatchObject({
            status: "failed",
            error: { message: expect.stringMatching(/sql|statement|table/iu) },
          })
          expect(provider.requests).toHaveLength(0)
        } else {
          expect(outcome).toMatchObject({ status: "idle", steps: 1 })
          expect(lastHistory(provider)[0]).toStrictEqual({
            role: scenario === "own" ? "assistant" : "user",
            content: caption("look", ref),
          })
        }
      }).pipe(Effect.provide(live(fixture)))
    })
  }

  for (const [threshold, drop, visible] of [
    [2, false, ["u3"]],
    [3, false, ["u2", "u3"]],
    [2, true, ["u2"]],
    [undefined, false, ["u2", "u3", "u4", "u5", "u6"]],
  ] as const) {
    it.effect(
      `rule 26: the newest ${threshold ?? "10 (default)"} filtered rows count both roles${drop ? " after dropping u3" : ""}`,
      () => {
        const turns = threshold === undefined ? 6 : 3
        const provider = new ScriptedProvider(Array.from({ length: turns }, (_, i) => ({ text: `a${i + 1}` })))
        const refs = new Map<string, AttachmentRef>()
        const attach = defineHook({
          id: "attach",
          hook: "before_create_message",
          execute: async (_, m) => {
            const ref = refs.get(m.content ?? "")
            return ref && m.role === "user" ? { ...m, attachments: [ref] } : m
          },
        })
        const filter = defineHook({
          id: "filter",
          hook: "filter_messages",
          execute: async (_, rows) => rows.filter((m) => !drop || m.content !== "u3"),
        })
        return Effect.gen(function* () {
          const target = yield* thread
          for (let i = 1; i <= turns; i++) {
            const label = `u${i}`
            refs.set(label, yield* write(target, `/${label}.png`))
            yield* send(target.id, label)
          }
          const expected = [...refs].flatMap(([label, ref], index) => {
            const body = caption(label, ref)
            const selected = visible.some((value) => value === label)
            const user = { role: "user", content: selected ? [text(body), image()] : body }
            return [
              ...(drop && label === "u3" ? [] : [user]),
              ...(index + 1 < turns ? [{ role: "assistant", content: `a${index + 1}` }] : []),
            ]
          })
          expect(provider.requests).toHaveLength(turns)
          expect(lastHistory(provider)).toStrictEqual(expected)
        }).pipe(
          Effect.provide(
            live(
              setup(provider, {
                hooks: [attach, filter],
                agent: { hooks: ["attach"] },
                prompt: { hooks: ["filter"], ...(threshold !== undefined && { recentImageThreshold: threshold }) },
              }),
            ),
          ),
        )
      },
    )
  }

  for (const change of ["replace", "move", "move and reattach", "delete"] as const) {
    it(`rule 26: ${change} keeps the old tool description bound to its original path and content`, async () => {
      const provider = new ScriptedProvider([
        { toolCalls: [call("A", "make")] },
        { toolCalls: [call("B", "change")] },
        done,
      ])
      const tools = {
        make: defineTool({
          description: "Return a PNG",
          execute: async () => ({ ...ok("original"), attachments: [png] }),
        }),
        change: defineTool({
          description: "Change the file",
          execute: async (state: ThreadState) => {
            const ref = refOf((await state.getMessages({ order: "asc" })).messages, "A")
            if (change === "move" || change === "move and reattach") {
              await state.moveFile(ref.path, "/moved.png")
              if (change === "move") {
                return ok(change)
              }
              return { ...ok("moved"), attachments: [{ ...ref, path: "/moved.png" }] }
            }
            if (change === "delete") {
              await state.unlinkFile(ref.path)
            } else {
              await state.writeFile(ref.path, new Uint8Array(pngBytes()).map((byte) => byte ^ 255).buffer, png.mimeType)
            }
            return ok(change)
          },
        }),
      }
      await using(spindleDriver, setup(provider, { tools }), async (session, id) => {
        await expect(session.send(id, "go")).resolves.toMatchObject({ status: "idle", steps: 3 })
        const rows = await session.messages(id)
        const ref = refOf(rows, "A")
        const final = lastHistory(provider)
        const original = { role: "tool", toolName: "make", toolCallId: "A", content: caption("original", ref) }
        const moved = change === "move and reattach" ? refOf(rows, "B") : undefined
        if (moved) {
          expect(moved).toMatchObject({ path: "/moved.png", id: ref.id })
        }
        expect(final.slice(1)).toStrictEqual([
          { role: "assistant", content: null, toolCalls: [call("A", "make")] },
          original,
          { role: "assistant", content: null, toolCalls: [call("B", "change")] },
          { role: "tool", toolCallId: "B", toolName: "change", content: moved ? caption("moved", moved) : change },
          ...(moved ? [lifted("B", "change")] : []),
        ])
        expect(provider.requests[1]?.messages.slice(-2)).toStrictEqual([original, lifted("A", "make")])
      })
    })
  }

  it.effect("rule 26: invalid references, unsupported records and out-of-range sizes keep their descriptions", () => {
    const provider = new ScriptedProvider([done])
    return Effect.gen(function* () {
      const target = yield* thread
      const valid = yield* write(target, "/ok.png")
      const refs = [
        { ...valid, id: "" },
        { ...valid, path: "/sub/../ok.png" },
        yield* write(target, "/empty.png", new ArrayBuffer(0)),
        yield* write(target, "/large.png", new ArrayBuffer(5 * MiB + 1)),
        yield* write(target, "/vector.svg", pngBytes(), "image/svg+xml"),
        { ...(yield* write(target, "/text", pngBytes(), "text/plain")), mimeType: "image/png" },
      ]
      yield* appendMessages(target.id, [{ role: "user", content: "fallbacks", attachments: refs }], true)
      yield* send(target.id)
      expect(lastHistory(provider)).toStrictEqual([
        { role: "user", content: caption("fallbacks", ...refs) },
        { role: "user", content: "go" },
      ])
    }).pipe(Effect.provide(live(setup(provider))))
  })

  it.effect("rules 26, 30: duplicate references each get one ordered copy of a two-MiB file", () => {
    const provider = new ScriptedProvider([done])
    return Effect.gen(function* () {
      const target = yield* thread
      const bytes = new Uint8Array(2 * MiB)
      bytes.fill(91, 0, MiB)
      bytes.fill(179, MiB)
      const ref = yield* write(target, "/chunks", bytes.buffer, "image/webp")
      const refs = [ref, { ...ref, name: "second", mimeType: "image/png" }]
      yield* appendMessages(target.id, [{ role: "user", content: "twice", attachments: refs }], true)
      yield* send(target.id)
      const content = lastHistory(provider)[0]?.content
      expect.assert(Array.isArray(content), "expected text and two image parts")
      expect(content.map((part) => part.type)).toStrictEqual(["text", "image", "image"])
      expect(content[0]).toStrictEqual(text(caption("twice", ...refs)))
      const expected = Base64.encode(bytes)
      for (const part of content.slice(1)) {
        expect.assert(part.type === "image")
        expect(part.mediaType).toBe("image/webp")
        expect(part.data === expected, "chunk order and byte count").toBe(true)
      }
    }).pipe(Effect.provide(live(setup(provider))))
  })

  it.effect("rule 26: the newest five four-MiB images share the twenty-MiB request budget", () => {
    const provider = new ScriptedProvider([done])
    return Effect.gen(function* () {
      const target = yield* thread
      const refs: AttachmentRef[] = []
      for (let i = 0; i < 6; i++) {
        const ref = yield* write(target, `/${i}.png`, new Uint8Array(4 * MiB).fill(i).buffer)
        refs.push(ref)
        yield* seed(target.id, `image ${i}`, [ref])
      }
      yield* send(target.id)
      const history = lastHistory(provider)
      expect(history).toHaveLength(7)
      for (const [i, ref] of refs.entries()) {
        const content = history[i]?.content
        const body = caption(`image ${i}`, ref)
        if (i === 0) {
          expect(content, "oldest image is text only").toBeTypeOf("string")
          expect(content).toBe(body)
        } else {
          expect.assert(Array.isArray(content), `expected image ${i}`)
          expect(content.map((part) => part.type)).toStrictEqual(["text", "image"])
          expect(content[0]).toStrictEqual(text(body))
          const [, part] = content
          expect.assert(part?.type === "image")
          expect(part.data === Base64.encode(new Uint8Array(4 * MiB).fill(i)), `bytes for image ${i}`).toBe(true)
        }
      }
    }).pipe(Effect.provide(live(setup(provider))))
  })

  it.effect("rule 26: six references to one four-MiB image count each image sent toward the budget", () => {
    const provider = new ScriptedProvider([done])
    return Effect.gen(function* () {
      const target = yield* thread
      const bytes = new Uint8Array(4 * MiB).fill(7)
      const ref = yield* write(target, "/shared.png", bytes.buffer)
      for (let i = 0; i < 6; i++) {
        yield* seed(target.id, `image ${i}`, [ref])
      }
      yield* send(target.id)
      const history = lastHistory(provider)
      expect(history).toHaveLength(7)
      const expected = Base64.encode(bytes)
      for (let i = 0; i < 6; i++) {
        const content = history[i]?.content
        const body = caption(`image ${i}`, ref)
        if (i === 0) {
          expect(content, "the oldest reference is past the budget").toBe(body)
          continue
        }
        expect.assert(Array.isArray(content), `expected image ${i}`)
        expect(content.map((part) => part.type)).toStrictEqual(["text", "image"])
        expect(content[0]).toStrictEqual(text(body))
        const [, part] = content
        expect.assert(part?.type === "image")
        expect(part.data === expected, `bytes for image ${i}`).toBe(true)
      }
    }).pipe(Effect.provide(live(setup(provider))))
  })

  it.effect(
    "rule 26: once the budget refuses a reference, an older one to a file already sent keeps its description",
    () => {
      const provider = new ScriptedProvider([done])
      return Effect.gen(function* () {
        const target = yield* thread
        const small = new Uint8Array(MiB).fill(1)
        const shared = yield* write(target, "/shared.png", small.buffer)
        // Oldest first. Newest first the sizes read 1, 5, 5, 5, 5, and 1 MiB.
        const refs = [shared]
        for (let i = 1; i <= 4; i++) {
          refs.push(yield* write(target, `/${i}.png`, new Uint8Array(5 * MiB).fill(i).buffer))
        }
        refs.push(shared)
        for (const [i, ref] of refs.entries()) {
          yield* seed(target.id, `image ${i}`, [ref])
        }
        yield* send(target.id)
        const history = lastHistory(provider)
        expect(history).toHaveLength(7)
        for (const [i, ref] of refs.entries()) {
          const content = history[i]?.content
          const body = caption(`image ${i}`, ref)
          if (i < 2) {
            expect(content, `image ${i} is past the budget`).toBe(body)
            continue
          }
          expect.assert(Array.isArray(content), `expected image ${i}`)
          expect(content.map((part) => part.type)).toStrictEqual(["text", "image"])
          const [, part] = content
          expect.assert(part?.type === "image")
          const bytes = i === 5 ? small : new Uint8Array(5 * MiB).fill(i)
          expect(part.data === Base64.encode(bytes), `bytes for image ${i}`).toBe(true)
        }
      }).pipe(Effect.provide(live(setup(provider))))
    },
  )

  it.effect("rule 28: the same side A attachment is text to A and a user image to B", () => {
    const a = new ScriptedProvider([{ text: "A done" }])
    const b = new ScriptedProvider([{ text: "B done" }])
    const fixture = setup(a, {
      models: [defineModel({ name: "model_b", provider: b.factory, model: "b", ...vision })],
      prompts: [
        definePrompt({
          name: "reviewer",
          prompt: "Review",
          toolDescription: "Review",
          model: "model_b",
          includeChat: true,
        }),
      ],
      agent: { sideB: { prompt: "reviewer" }, maxSessionTurns: 2 },
    })
    return Effect.gen(function* () {
      const target = yield* thread
      const ref = yield* write(target, "/a.png")
      yield* seed(target.id, "from A", [ref], "assistant")
      yield* send(target.id)
      const body = caption("from A", ref)
      expect(lastHistory(a)).toStrictEqual([
        { role: "assistant", content: body },
        { role: "user", content: "go" },
      ])
      expect(lastHistory(b)).toStrictEqual([
        { role: "user", content: [text(body), image()] },
        { role: "assistant", content: "go" },
        { role: "user", content: "A done" },
      ])
    }).pipe(Effect.provide(live(fixture)))
  })

  it("rule 29: sibling results precede their image, the injected note and the next image group", async () => {
    const first = [call("A", "illustrate"), call("B", "noop")]
    const second = [call("C", "another")]
    const provider = new ScriptedProvider([{ toolCalls: first }, { toolCalls: second }, done])
    const tools = {
      illustrate: defineTool({
        description: "Inject a note while drawing",
        execute: async (state: ThreadState) => {
          await state.injectMessage({ role: "user", content: "intervening note" })
          return { ...ok("drawing"), attachments: [png] }
        },
      }),
      noop: stubTool("Return text", "plain"),
      another: defineTool({ description: "Draw again", execute: async () => ({ ...ok("again"), attachments: [png] }) }),
    }
    await using(spindleDriver, setup(provider, { tools }), async (session, id) => {
      await expect(session.send(id, "go")).resolves.toMatchObject({ status: "idle", steps: 3 })
      const rows = await session.messages(id)
      const injected = rows.findIndex((m) => m.content === "intervening note")
      expect(injected).toBeGreaterThan(rows.findIndex((m) => m.tool_calls?.includes('"A"')))
      expect(injected).toBeLessThan(rows.findIndex((m) => m.tool_call_id === "A"))
      const group = [
        { role: "assistant", content: null, toolCalls: first },
        { role: "tool", toolCallId: "A", toolName: "illustrate", content: caption("drawing", refOf(rows, "A")) },
        { role: "tool", toolCallId: "B", toolName: "noop", content: "plain" },
        lifted("A", "illustrate"),
        { role: "user", content: "intervening note" },
      ]
      expect(lastHistory(provider).slice(1)).toStrictEqual([
        ...group,
        { role: "assistant", content: null, toolCalls: second },
        { role: "tool", toolCallId: "C", toolName: "another", content: caption("again", refOf(rows, "C")) },
        lifted("C", "another"),
      ])
      expect(provider.requests[1]?.messages.slice(2)).toStrictEqual(group)
    })
  })

  for (const hooked of [false, true]) {
    it(`rule 29: error images keep the provider error envelope ${hooked ? "through an identity hook" : "without hooks"}`, async () => {
      const provider = new ScriptedProvider([{ toolCalls: [call("A", "draw")] }, done])
      const observed: unknown[] = []
      const hook = defineHook({
        id: "inspect",
        hook: "prefilter_llm_history",
        execute: async (_, messages) => {
          observed.push(...messages.filter((m) => m.role === "tool"))
          return messages
        },
      })
      const fixture = setup(provider, {
        tools: {
          draw: defineTool({
            description: "Drawing fails",
            execute: async () => ({
              status: "error" as const,
              error: "could not draw",
              attachments: [png],
            }),
          }),
        },
        ...(hooked && { hooks: [hook], prompt: { hooks: ["inspect"] } }),
      })
      await using(spindleDriver, fixture, async (session, id) => {
        await expect(session.send(id, "go")).resolves.toMatchObject({ status: "idle", steps: 2 })
        const body = caption("could not draw", refOf(await session.messages(id), "A"))
        const initial = [
          { role: "system", content: "You are a test assistant." },
          { role: "user", content: "go" },
        ]
        lastHistory(provider)
        expect(provider.requests[0]?.messages).toStrictEqual(initial)
        if (hooked) {
          expect(observed).toMatchObject([
            { role: "tool", tool_status: "error", tool_call_id: "A", content: [text(body), image()] },
          ])
        }
        expect(provider.requests[1]?.messages).toStrictEqual([
          ...initial,
          { role: "assistant", content: null, toolCalls: [call("A", "draw")] },
          { role: "tool", toolCallId: "A", toolName: "draw", content: { type: "error", error: body } },
          lifted("A", "draw"),
        ])
      })
    })
  }

  it("rule 29: a hook's error result holding a file part is refused, as every error with parts was", async () => {
    const provider = new ScriptedProvider([{ toolCalls: [call("A", "noop")] }, done])
    const file = { type: "file" as const, data: "JVBERi0xLjQ=", mediaType: "application/pdf" }
    const hook = defineHook({
      id: "fail",
      hook: "prefilter_llm_history",
      execute: async (_, messages) =>
        messages.map((m) =>
          m.role === "tool" ? { ...m, tool_status: "error" as const, content: [text("failed"), file] } : m,
        ),
    })
    const fixture = setup(provider, {
      tools: { noop: stubTool("Return text", "plain") },
      hooks: [hook],
      prompt: { hooks: ["fail"] },
    })
    await using(spindleDriver, fixture, async (session, id) => {
      await expect(session.send(id, "go")).resolves.toMatchObject({ status: "idle", steps: 2 })
    })
    expect(lastHistory(provider)).toStrictEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: null, toolCalls: [call("A", "noop")] },
      { role: "tool", toolCallId: "A", toolName: "noop", content: "plain" },
    ])
    expect(JSON.stringify(provider.requests)).not.toContain("[file content]")
  })

  it("rule 26: hooks can add redacted user and tool images on a model without vision", async () => {
    const provider = new ScriptedProvider([{ toolCalls: [call("A", "noop")] }, done])
    const secret = "MEDIA-SECRET-124"
    const hook = defineHook({
      id: "add",
      hook: "prefilter_llm_history",
      execute: async (state, messages) => {
        const mediaType = (await state.env("MEDIA")) ?? ""
        return messages.map((m) =>
          m.role === "user" || m.role === "tool"
            ? {
                ...m,
                content: [text(String(m.content)), image(m.role === "user" ? "dXNlcg==" : "dG9vbA==", mediaType)],
              }
            : m,
        )
      },
    })
    const fixture = setup(provider, {
      model: {},
      tools: { noop: stubTool("Return text", "plain") },
      hooks: [hook],
      prompt: { hooks: ["add"] },
    })
    await using(
      spindleDriver,
      fixture,
      async (session, id) => {
        await expect(session.send(id, "go")).resolves.toMatchObject({ status: "idle", steps: 2 })
        const user = { role: "user", content: [text("go"), image("dXNlcg==", "[redacted]")] }
        expect(lastHistory(provider)).toStrictEqual([
          user,
          { role: "assistant", content: null, toolCalls: [call("A", "noop")] },
          { role: "tool", toolCallId: "A", toolName: "noop", content: "plain" },
          lifted("A", "noop", image("dG9vbA==", "[redacted]")),
        ])
        expect(provider.requests[0]?.messages.slice(1)).toStrictEqual([user])
      },
      { instanceEnv: { MEDIA: secret } },
    )
  })

  for (const valid of [true, false]) {
    it.effect(
      `rule 26, send admission: ${valid ? "stores the human reference and sends its image" : "rejects a non-reference before admitting anything"}`,
      () => {
        const provider = new ScriptedProvider([done])
        return Effect.gen(function* () {
          const target = yield* thread
          const ref = yield* write(target, "/input.png")
          const attachments: AttachmentRef[] = valid ? [ref] : [ref, JSON.parse('{"type":"file"}')]
          const options = { retries: 0, attachments }
          let admitted = false
          const result = yield* (yield* ThreadSupervisor)
            .send(target.id, "look", {
              ...options,
              onAdmitted: () => {
                admitted = true
              },
            })
            .pipe(Effect.result)
          const rows = (yield* storedMessages(target.id)).messages
          for (const req of provider.requests) {
            groupsAreContiguous(req.messages)
          }
          if (valid) {
            expect(result._tag).toBe("Success")
            expect(rows[0]).toMatchObject({ role: "user", content: "look", attachments: [ref] })
            expect(lastHistory(provider)).toStrictEqual([
              { role: "user", content: [text(caption("look", ref)), image()] },
            ])
          } else {
            expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "InvalidOption" } })
            expect(admitted).toBe(false)
            expect(rows).toStrictEqual([])
            expect(provider.requests).toHaveLength(0)
            const sql = yield* SqlClient
            expect(yield* sql`SELECT seq FROM queue WHERE thread_id = ${target.id}`).toStrictEqual([])
          }
        }).pipe(Effect.provide(live(setup(provider))))
      },
    )
  }

  it.effect("rule 26, send admission: options.attachments is read exactly once", () => {
    const provider = new ScriptedProvider([done])
    return Effect.gen(function* () {
      const target = yield* thread
      const ref = yield* write(target, "/input.png")
      let reads = 0
      const options = Object.defineProperty({ retries: 0 }, "attachments", {
        enumerable: true,
        get: () => {
          reads++
          return [ref]
        },
      })
      yield* (yield* ThreadSupervisor).send(target.id, "look", options)
      expect(reads).toBe(1)
      expect(lastHistory(provider)).toStrictEqual([{ role: "user", content: [text(caption("look", ref)), image()] }])
    }).pipe(Effect.provide(live(setup(provider))))
  })

  it.effect("send admission: an option callback still runs with the caller's options as this", () => {
    const provider = new ScriptedProvider([done])
    return Effect.gen(function* () {
      const target = yield* thread
      const ref = yield* write(target, "/input.png")
      const options = {
        attachments: [ref],
        seq: null as number | null,
        onAdmitted(seq: number) {
          this.seq = seq
        },
      }
      yield* (yield* ThreadSupervisor).send(target.id, "look", options)
      expect(options.seq).toBeTypeOf("number")
    }).pipe(Effect.provide(live(setup(provider))))
  })

  it.effect("send admission: a send callback that a class defines on its prototype still runs", () => {
    const provider = new ScriptedProvider([done])
    class Options {
      seq: number | null = null
      readonly attachments: readonly AttachmentRef[]
      constructor(attachments: readonly AttachmentRef[]) {
        this.attachments = attachments
      }
      onAdmitted(seq: number) {
        this.seq = seq
      }
    }
    return Effect.gen(function* () {
      const target = yield* thread
      const options = new Options([yield* write(target, "/input.png")])
      yield* (yield* ThreadSupervisor).send(target.id, "look", options)
      expect(options.seq).toBeTypeOf("number")
    }).pipe(Effect.provide(live(setup(provider))))
  })

  it.effect("rule 26: a past tool result that rendering hides spends none of the request budget", () => {
    const provider = new ScriptedProvider([{ toolCalls: [call("A", "returning")] }, { text: "a1" }, done])
    const refs: AttachmentRef[] = []
    return Effect.gen(function* () {
      const target = yield* thread
      const small = yield* write(target, "/small.png")
      const big = yield* write(target, "/big.png", new Uint8Array(5 * MiB).fill(1).buffer)
      refs.push(big, big, big, big)
      yield* seed(target.id, "look", [small])
      yield* send(target.id, "first")
      yield* send(target.id)
      expect(lastHistory(provider)).toStrictEqual([
        { role: "user", content: [text(caption("look", small)), image()] },
        { role: "user", content: "first" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "go" },
      ])
    }).pipe(Effect.provide(live(pastResult(provider, refs))))
  })

  it.effect("rule 26: the result of the other side's call spends none of side B's request budget", () => {
    const a = new ScriptedProvider([{ toolCalls: [call("A", "returning")] }, { text: "A done" }])
    const b = new ScriptedProvider([{ text: "B done" }])
    const refs: AttachmentRef[] = []
    const fixture = setup(a, {
      tools: { returning: returning(refs) },
      hooks: [identity],
      models: [defineModel({ name: "model_b", provider: b.factory, model: "b", ...vision })],
      prompts: [
        definePrompt({
          name: "reviewer",
          prompt: "Review",
          toolDescription: "Review",
          model: "model_b",
          includeChat: true,
          includePastTools: false,
          hooks: ["identity"],
        }),
      ],
      agent: { sideB: { prompt: "reviewer" }, maxSessionTurns: 2 },
    })
    return Effect.gen(function* () {
      const target = yield* thread
      const small = yield* write(target, "/small.png")
      const big = yield* write(target, "/big.png", new Uint8Array(5 * MiB).fill(1).buffer)
      refs.push(big, big, big, big)
      yield* seed(target.id, "look", [small], "assistant")
      yield* send(target.id)
      expect(lastHistory(b)).toStrictEqual([
        { role: "user", content: [text(caption("look", small)), image()] },
        { role: "assistant", content: "go" },
        { role: "user", content: "A done" },
      ])
    }).pipe(Effect.provide(live(fixture)))
  })

  it.effect("rule 30: an image only on a hidden past tool result reads no file", () => {
    const provider = new ScriptedProvider([{ toolCalls: [call("A", "returning")] }, { text: "a1" }, done])
    const refs: AttachmentRef[] = []
    return Effect.gen(function* () {
      const target = yield* thread
      refs.push(yield* write(target, "/hidden.png"))
      yield* send(target.id, "first")
      const sql = yield* SqlClient
      yield* sql`ALTER TABLE files RENAME TO files_hidden`
      yield* send(target.id)
      expect(lastHistory(provider)).toStrictEqual([
        { role: "user", content: "first" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "go" },
      ])
    }).pipe(Effect.provide(live(pastResult(provider, refs))))
  })

  it("rule 30: selection reads only the newest eligible window of 5,001 rows", () => {
    const ref: AttachmentRef = {
      type: "file",
      path: "/image.png",
      id: "v1",
      name: png.name,
      mimeType: png.mimeType,
      size: pngBytes().byteLength,
    }
    const rows = Array.from({ length: 5001 }, (_, seq) => ({
      seq,
      message: { id: String(seq), role: "user" as const, content: "look", created_at: seq, attachments: [ref] },
    }))
    const reads: number[] = []
    const counted = new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/u.test(key)) {
          reads.push(Number(key))
        }
        return Reflect.get(target, key, receiver)
      },
    })
    // Rendering emits every row, so only the window limits what selection reads.
    const emitted = new Set(rows.keys())
    const threshold = 3
    const slots = selectImages(counted, emitted, { supportsImages: true, recentImageThreshold: threshold })
    expect([...slots.keys()].toSorted((a, b) => a - b)).toStrictEqual([4998, 4999, 5000])
    for (const selected of slots.values()) {
      expect(selected).toStrictEqual([{ path: ref.path, id: ref.id }])
    }
    expect(reads.toSorted((a, b) => a - b)).toStrictEqual([4998, 4999, 5000])
  })
})
