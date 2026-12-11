import { describe, expect } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { stubTool } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { external } from "#runtime/store/model.ts"
import { reclassifying } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import {
  chunks,
  content,
  finish,
  heldOpening,
  liveServer,
  pause,
  reasoning,
  records,
  through,
  transcript,
} from "#runtime/test/server/live-frame-fixtures.ts"
import type { Wire } from "#runtime/test/server/live-frame-fixtures.ts"
import { bearer, prefix, streamTest } from "#runtime/test/server/stream-fixtures.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"
import { sealedFor } from "#runtime/test/store/env-rows.ts"

const marker = "example-only-marker"
const variable = "FRAME_VALUE"
const writeValue = (db: string, value: string, type: "secret" | "text") =>
  ThreadStore.use((store) => store.setEnv("mine", variable, value, type, external)).pipe(Effect.provide(storeAt(db)))
// A row a parent transferred, as a scopedEnv transfer or its rotation writes it.
const writeTransfer = (db: string, value: string) =>
  SqlClient.use((sql) =>
    Effect.flatMap(
      sealedFor(sql, "mine", "REGION", value),
      (sealed) =>
        sql`INSERT OR REPLACE INTO thread_env(thread_id,name,sealed,type,transfer) VALUES('mine','REGION',${sealed},'text',1)`,
    ),
  ).pipe(Effect.provide(storeAt(db)), Effect.andThen(Effect.sync(reclassifying)))

describe("live frame redaction", () => {
  const secret = 'synth"line\r\nwith\u007Fend'
  for (const [form, value] of [
    ["literal", secret],
    ["JSON-escaped", JSON.stringify(secret).slice(1, -1)],
    ["sanitized", 'synth"line\nwithend'],
  ] as const) {
    streamTest(
      `screens the ${form} secret split across three deltas on each channel`,
      Effect.gen(function* () {
        const parts = [value.slice(0, 4), value.slice(4, -3), value.slice(-3)]
        const provider = new ScriptedProvider([
          {
            chunks: [
              content("answer<"),
              reasoning("thought["),
              ...parts.flatMap((p) => [content(p), reasoning(p)]),
              content(">done"),
              reasoning("]end"),
              finish,
            ],
          },
        ])
        const s = yield* liveServer({ provider })
        yield* writeValue(s.db, secret, "secret")
        const peer = yield* s.subscribe("?reasoning=true")
        const frames = yield* transcript(peer, yield* s.post())
        expect(chunks(frames, "message_chunk")).toBe("answer<[redacted]>done")
        expect(chunks(frames, "reasoning_chunk")).toBe("thought[[redacted]]end")
      }),
    )
  }

  for (const change of ["setEnv", "handoff"] as const) {
    streamTest(
      `rechecks classification after ${change} between provider deltas`,
      Effect.gen(function* () {
        const hold = pause()
        const provider = new ScriptedProvider([
          {
            chunks: [
              content(`before:${marker}|`),
              reasoning(`first:${marker}|`),
              hold.wait,
              content(marker),
              reasoning(marker),
              finish,
            ],
          },
        ])
        const s = yield* liveServer({
          provider,
          agents: [defineAgent({ name: "vault", sideA: { prompt: "private" }, sideB: { human: true } })],
          prompts: [
            definePrompt({
              name: "private",
              model: "scripted",
              prompt: "answer",
              toolDescription: "Private",
              variables: [{ name: variable, description: "Test marker", type: "secret", required: false }],
            }),
          ],
        })
        yield* Effect.addFinalizer(() => Effect.sync(hold.release))
        if (change === "handoff") {
          yield* writeValue(s.db, marker, "text")
        }
        const peer = yield* s.subscribe("?reasoning=true")
        const sent = yield* s.post()
        yield* hold.entered
        // Drive the same committed identity change as handoff.ts on an independent connection. Retiring the active turn
        // through its own tool would cancel the provider whose next delta exercises the process-wide version.
        if (change === "handoff") {
          yield* ThreadStore.use((store) => store.setAgent("mine", "vault", {}, external, null)).pipe(
            Effect.provide(storeAt(s.db)),
          )
        } else {
          yield* writeValue(s.db, marker, "secret")
        }
        hold.release()
        const frames = yield* transcript(peer, sent)
        expect(chunks(frames, "message_chunk")).toBe(`before:${marker}|[redacted]`)
        expect(chunks(frames, "reasoning_chunk")).toBe(`first:${marker}|[redacted]`)
      }),
    )
  }

  streamTest(
    "redacts a public row when a provider hands off to an agent declaring its name secret",
    Effect.gen(function* () {
      const provider = new ScriptedProvider([
        {
          chunks: [
            content("out:"),
            content(marker),
            { type: "tool-call-start", id: "transfer", name: "vault" },
            { type: "tool-call-done", id: "transfer", arguments: {} },
            { ...finish, finishReason: "tool_calls" },
          ],
        },
        { chunks: [content("in:"), content(marker), reasoning("thought:"), reasoning(marker), finish] },
      ])
      const s = yield* liveServer({
        provider,
        prompt: { tools: ["vault"] },
        agents: [
          defineAgent({
            name: "vault",
            exposeAsTool: true,
            toolDescription: "Accept handoff",
            sideA: { prompt: "private" },
            sideB: { human: true },
          }),
        ],
        prompts: [
          definePrompt({
            name: "private",
            model: "scripted",
            prompt: "answer",
            toolDescription: "answer",
            variables: [{ name: variable, description: "Test marker", type: "secret", required: false }],
          }),
        ],
      })
      yield* writeValue(s.db, marker, "text")
      const peer = yield* s.subscribe("?reasoning=true")
      const frames = yield* transcript(peer, yield* s.post())
      expect(provider.requests).toHaveLength(2)
      expect(yield* s.sql`SELECT agent_id FROM threads WHERE id='mine'`).toEqual([{ agent_id: "vault" }])
      expect(chunks(frames, "message_chunk")).toBe(`out:${marker}in:[redacted]`)
      expect(chunks(frames, "reasoning_chunk")).toBe("thought:[redacted]")
      // A read projects with the same classification, so the row the new agent declares secret is redacted there too.
      const page = yield* s.request(`${prefix}/threads/mine/messages`, { headers: bearer(s.key) })
      const { messages } = (yield* Effect.promise(() => page.json())) as { messages: { content: string | null }[] }
      expect(messages.map((m) => m.content)).toContain("out:[redacted]")
      expect(JSON.stringify(messages)).not.toContain(marker)
    }),
  )

  streamTest(
    "rechecks the run's live secret set after instanceEnv between deltas",
    Effect.gen(function* () {
      const name = "M511_UNDECLARED_INSTANCE_VALUE"
      vi.stubEnv(name, marker)
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()))
      let observed: string | undefined
      const hook = defineHook({
        id: "learn",
        hook: "tool_call_started",
        execute: async (state) => {
          observed = await state.instanceEnv?.(name)
        },
      })
      const provider = new ScriptedProvider([
        {
          chunks: [
            content("before:"),
            reasoning("first:"),
            { type: "tool-call-start", id: "probe", name: "work" },
            content(marker),
            reasoning(marker),
            { type: "tool-call-done", id: "probe", arguments: {} },
            finish,
          ],
        },
        { text: "finished" },
      ])
      const s = yield* liveServer({
        provider,
        tools: { work: stubTool("Work", "done") },
        hooks: [hook],
        prompt: { hooks: ["learn"] },
      })
      const peer = yield* s.subscribe("?reasoning=true")
      const frames = yield* transcript(peer, yield* s.post())
      expect(observed).toBe(marker)
      expect(chunks(frames, "message_chunk")).toBe("before:[redacted]finished")
      expect(chunks(frames, "reasoning_chunk")).toBe("first:[redacted]")
    }),
  )

  streamTest(
    "rescreens buffered chunk text against secrets classified before the socket opens",
    Effect.gen(function* () {
      const opening = yield* heldOpening()
      const hold = pause()
      const s = yield* liveServer({
        provider: new ScriptedProvider([
          { chunks: [content(marker), reasoning(marker), hold.wait, content(" done"), reasoning(" end"), finish] },
        ]),
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          hold.release()
          opening.release()
        }),
      )
      const live = yield* s.subscribe("?reasoning=true")
      opening.arm()
      const buffered = yield* s.subscribe("?reasoning=true")
      yield* opening.entered
      const sent = yield* s.post()
      yield* hold.entered
      const before = yield* through(
        live,
        "unclassified reasoning before classification",
        (f) => f.type === "reasoning_chunk" && f.chunk.includes(marker),
      )
      expect(chunks(before, "message_chunk")).toBe(marker)
      yield* writeValue(s.db, marker, "secret")
      opening.release()
      hold.release()
      const frames = yield* transcript(buffered, sent)
      expect(chunks(frames, "message_chunk")).toBe("[redacted] done")
      expect(chunks(frames, "reasoning_chunk")).toBe("[redacted] end")
    }),
  )

  streamTest(
    "rescreens a buffered secret split across chunks and across the end of the buffer",
    Effect.gen(function* () {
      const opening = yield* heldOpening()
      const hold = pause()
      const [head, tail] = [marker.slice(0, 13), marker.slice(13)]
      const s = yield* liveServer({
        provider: new ScriptedProvider([
          {
            chunks: [
              content(head),
              reasoning(head),
              reasoning(tail),
              hold.wait,
              content(tail),
              content(" done"),
              // A tail that could begin the value is held until the message ends, then flushed.
              reasoning(` end ${head}`),
              finish,
            ],
          },
        ]),
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          hold.release()
          opening.release()
        }),
      )
      const live = yield* s.subscribe("?reasoning=true")
      opening.arm()
      const buffered = yield* s.subscribe("?reasoning=true")
      yield* opening.entered
      const sent = yield* s.post()
      yield* hold.entered
      yield* through(
        live,
        "the value's second part before classification",
        (f) => f.type === "reasoning_chunk" && f.chunk === tail,
      )
      yield* writeValue(s.db, marker, "secret")
      opening.release()
      hold.release()
      const frames = yield* transcript(buffered, sent)
      expect(chunks(frames, "message_chunk")).toBe("[redacted] done")
      expect(chunks(frames, "reasoning_chunk")).toBe(`[redacted] end ${head}`)
      const stored = records(frames).at(-1)
      expect(frames.findLastIndex((f) => f.type === "reasoning_chunk")).toBeLessThan(frames.indexOf(stored as Wire))
    }),
  )

  // M7-3b fix round 1, finding 3: a replay screens with every rule of the run's screen, the short transfers included.
  streamTest(
    "rescreens buffered chunk text against a short transferred row that rotates while the socket opens",
    Effect.gen(function* () {
      const opening = yield* heldOpening()
      const hold = pause()
      // Past the short rules' lookahead, so the run releases the mention before the row rotates.
      const said = "in us, then a sentence long enough to leave the lookahead"
      const s = yield* liveServer({
        provider: new ScriptedProvider([{ chunks: [content(said), hold.wait, content(" done"), finish] }]),
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          hold.release()
          opening.release()
        }),
      )
      yield* writeTransfer(s.db, "eu")
      const live = yield* s.subscribe()
      opening.arm()
      const buffered = yield* s.subscribe()
      yield* opening.entered
      const sent = yield* s.post()
      yield* hold.entered
      yield* through(
        live,
        "the mention before the rotation",
        (f) => f.type === "message_chunk" && f.chunk.includes("us,"),
      )
      yield* writeTransfer(s.db, "us")
      opening.release()
      hold.release()
      const frames = yield* transcript(buffered, sent)
      expect(chunks(frames, "message_chunk")).toBe(`${said.replace("us", "[redacted]")} done`)
    }),
  )
})
