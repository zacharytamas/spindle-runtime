import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive } from "#platform"
import { screenJson, transferMembers } from "#runtime/execution/redact.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import {
  decodeResponse,
  decodeAnswers,
  decodeCompletion,
  decodeQuestion,
  normalizeAnswers,
} from "#runtime/invocation/interactive-result.ts"
import { calls } from "#runtime/test/execution/upward-fixtures.ts"
import { interactiveSetup } from "#runtime/test/invocation/interactive-fixture.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const MiB = 1024 * 1024
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength
const questions = [
  { id: "target", prompt: "Which Node version does CI run?" },
  { id: "compat", prompt: "Which older versions must still work?" },
]
const stopped = (value: unknown, status: "success" | "error" = "success") => ({
  tool: "ask_caller",
  callId: "c1",
  status,
  value,
})

describe("interactive invocation results", () => {
  it("decodes a successful question with optional progress and a partial result", () => {
    expect(decodeQuestion(stopped({ questions }))).toStrictEqual({ questions })
    const partial = { questions, progress: "Reviewing web-api", result: { package: "web-api", steps: [1, null] } }
    expect(decodeQuestion(stopped(partial))).toStrictEqual(partial)
  })

  it("rejects a failed stop tool and malformed or extended question payloads", () => {
    const [first] = questions
    for (const outcome of [
      undefined,
      stopped({ questions }, "error"),
      stopped(JSON.stringify({ questions })),
      stopped(null),
      stopped(questions),
      stopped({ questions: [] }),
      stopped({ questions: first }),
      stopped({ questions: [first, { ...first, prompt: "again" }] }),
      stopped({ questions: [{ id: " ", prompt: "p" }] }),
      stopped({ questions: [{ id: "a", prompt: "\n" }] }),
      stopped({ questions: [{ id: 1, prompt: "p" }] }),
      stopped({ questions: [{ ...first, choices: [] }] }),
      stopped({ questions, status: "needs_input" }),
      stopped({ questions, continuation: "c1" }),
      stopped({ questions, progress: 1 }),
      stopped({ questions, result: [] }),
      stopped({ questions, result: null }),
      stopped({ questions, result: { count: Number.MAX_SAFE_INTEGER + 1 } }),
      stopped({ questions, progress: "é".repeat(MiB / 2) }),
    ]) {
      expect(decodeQuestion(outcome)).toBeUndefined()
    }
  })

  it("keeps every key of a dynamic result object", () => {
    const result = JSON.parse('{"__proto__":{"admin":true},"constructor":"kept","nested":{"__proto__":[1]}}')
    const decoded = decodeQuestion(stopped({ questions, result }))
    expect(JSON.stringify(decoded?.result)).toBe(JSON.stringify(result))
    expect(Object.hasOwn(decoded?.result ?? {}, "__proto__")).toBe(true)
    const text = JSON.stringify(result)
    expect(JSON.stringify(decodeCompletion(text))).toBe(text)
    const response = decodeResponse({ status: "completed", result })
    expect(JSON.stringify(response?.result)).toBe(text)
  })

  it("screens nested keys and values and rejects collisions within the same object", () => {
    const secrets = new Set(["first-secret", "second-secret"])
    const result = JSON.parse('{"__proto__":[{"first-secret":"second-secret"},{"second-secret":2}]}')
    expect(JSON.stringify(screenJson(result, secrets))).toBe(
      '{"__proto__":[{"[redacted]":"[redacted]"},{"[redacted]":2}]}',
    )
    for (const key of ["second-secret", "[redacted]"]) {
      expect(screenJson({ nested: [{ "first-secret": 1, [key]: 2 }] }, secrets)).toBeUndefined()
    }
  })

  it("preserves short JSON literals unless a transferred secret classifies them", () => {
    for (const value of [42, true, null]) {
      const secret = String(value)
      const result = { nested: [value] }
      expect(screenJson(result, new Set([secret]))).toStrictEqual(result)
      expect(screenJson(result, new Set(transferMembers([["VALUE", secret]])))).toBeUndefined()
    }
  })

  it.effect("rejects a question if initial stop-tool redaction would overwrite a result key", () => {
    const result = { "first-secret": 1, "[redacted]": 2 }
    const { setup } = interactiveSetup([calls("ask_caller", { questions, result })])
    const layer = makeLayer(setup, { defaults: { secrets: new Set(["first-secret"]) } })
    return Effect.gen(function* () {
      const supervisor = yield* ThreadSupervisor
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* supervisor.send(id, "Plan the upgrade")
      expect(outcome).toMatchObject({
        reason: "stop_tool",
        stopTool: { status: "success", value: { questions, result: { "[redacted]": 2 } } },
      })
      expect(decodeQuestion(outcome?.stopTool)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide([layer, PlatformLive]))
  })

  it.effect("keeps the first stop outcome but rejects two question batches in one step", () => {
    const first = { questions: [questions[0]] }
    const second = { questions: [questions[1]] }
    const { setup } = interactiveSetup([
      {
        toolCalls: [
          { name: "ask_caller", arguments: first },
          { name: "ask_caller", arguments: second },
        ],
      },
    ])
    const layer = makeLayer(setup)
    return Effect.gen(function* () {
      const supervisor = yield* ThreadSupervisor
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* supervisor.send(id, "Plan the upgrade")
      expect(outcome).toMatchObject({ reason: "stop_tool", stopTool: { status: "success", value: first } })
      expect(decodeQuestion(outcome?.stopTool)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide([layer, PlatformLive]))
  })

  it("decodes a final object and rejects malformed JSON, non-objects and unsafe integers", () => {
    expect(decodeCompletion('{ "target": "24", "compatibility": ["22"] }')).toStrictEqual({
      target: "24",
      compatibility: ["22"],
    })
    expect(decodeCompletion("{}")).toStrictEqual({})
    for (const text of [undefined, "", "{", "[]", '["x"]', '"x"', "null", "1", '{"n":9007199254740993}']) {
      expect(decodeCompletion(text)).toBeUndefined()
    }
  })

  it("bounds a final object by its compact UTF-8 bytes", () => {
    const exact = `{ "v": "${"é".repeat((MiB - bytes({ v: "" })) / 2)}" }`
    expect(decodeCompletion(exact)).toBeDefined()
    expect(decodeCompletion(exact.replace('"v"', '"vv"'))).toBeUndefined()
  })

  it("validates both published forms and counts the continuation in the size bound", () => {
    const asking = {
      status: "needs_input",
      continuation: "c1",
      progress: "Reviewing web-api",
      result: { note: "é" },
      questions,
    } as const
    const done = { status: "completed", result: { target: "24", compatibility: "Keep Node 22" } } as const
    expect(decodeResponse(asking)).toStrictEqual(asking)
    expect(decodeResponse({ status: "needs_input", continuation: "c2", questions })).toBeDefined()
    expect(decodeResponse(done)).toStrictEqual(done)
    for (const response of [
      { ...done, continuation: "c1" },
      { ...done, questions },
      { ...done, result: [] },
      { status: "completed" },
      { status: "needs_input", questions },
      { ...asking, continuation: "" },
      { ...asking, continuation: " " },
      { ...asking, questions: [] },
      { ...asking, extra: true },
      { ...asking, status: "failed" },
      { ...done, result: { n: 2 ** 53 } },
      undefined,
    ]) {
      expect(decodeResponse(response)).toBeUndefined()
    }
    const fill = (size: number) => ({
      ...asking,
      continuation: "c".repeat(size - bytes({ ...asking, continuation: "" })),
    })
    expect(decodeResponse(fill(MiB))).toBeDefined()
    expect(decodeResponse(fill(MiB + 1))).toBeUndefined()
  })

  it("accepts only a strict answer envelope with nonblank answers", () => {
    const answers = [{ id: "target", answer: "  24\n" }]
    expect(decodeAnswers({ continuation: "c1", answers })).toStrictEqual({ continuation: "c1", answers })
    for (const input of [
      undefined,
      [],
      { answers },
      { continuation: "", answers },
      { continuation: " ", answers },
      { continuation: "c1", answers: [{ id: " ", answer: "24" }] },
      { continuation: "c1", answers: [] },
      { continuation: "c1", answers: answers[0] },
      { continuation: "c1", answers, agent: "other" },
      { continuation: "c1", answers: [{ ...answers[0], extra: 1 }] },
      { continuation: "c1", answers: [{ id: "target", answer: " \n\t" }] },
      { continuation: "c1", answers: [{ id: "target", answer: "" }] },
      { continuation: "c1", answers: [{ id: "target", answer: 24 }] },
      { continuation: "c1", answers: [{ id: "target", answer: { text: "24" } }] },
      { continuation: "c1", answers: [{ id: "target", answer: "é".repeat(MiB / 2) }] },
    ]) {
      expect(decodeAnswers(input)).toBeUndefined()
    }
  })

  it("orders a complete batch by question and rejects missing, duplicate and unknown ids", () => {
    const expected = ["target", "compat"]
    const target = { id: "target", answer: " 24 " }
    const compat = { id: "compat", answer: "Keep Node 22" }
    const ordered = normalizeAnswers(expected, [target, compat])
    expect(ordered).toStrictEqual([target, compat])
    expect(normalizeAnswers(expected, [compat, target])).toStrictEqual(ordered)
    expect(normalizeAnswers(expected, [compat, { ...target, answer: "24" }])).not.toStrictEqual(ordered)
    for (const answers of [
      [],
      [target],
      [target, target],
      [target, compat, compat],
      [target, { id: "other", answer: "x" }],
      [target, compat, { id: "other", answer: "x" }],
    ]) {
      expect(normalizeAnswers(expected, answers)).toBeUndefined()
    }
    expect(normalizeAnswers(["target", "target"], [target, compat])).toBeUndefined()
  })

  it.effect("decodes a real stop-tool question and the session result that follows its answer", () => {
    const turn = { progress: "Reviewing web-api", questions: [questions[0]] }
    const final = { target: "24" }
    const { provider, setup } = interactiveSetup([calls("ask_caller", turn), calls("finish", { result: final })])
    const sessions: string[] = []
    const layer = makeLayer(setup, {
      supervisor: {
        onRootRun: () => (answer) => {
          if ("session" in answer) {
            sessions.push(answer.session)
          }
        },
      },
    })
    return Effect.gen(function* () {
      const supervisor = yield* ThreadSupervisor
      const { id } = yield* createThread("assistant")
      const { outcome } = yield* supervisor.send(id, "Plan the web-api upgrade")
      expect(outcome).toMatchObject({ status: "idle", reason: "stop_tool" })
      expect(decodeQuestion(outcome?.stopTool)).toStrictEqual(turn)
      expect(provider.requests).toHaveLength(1)
      const answers = normalizeAnswers(["target"], [{ id: "target", answer: "24" }])
      const next = yield* supervisor.send(id, JSON.stringify({ answers }))
      expect(next.outcome).toMatchObject({ status: "idle", reason: "state_stop_session" })
      expect(sessions).toStrictEqual([JSON.stringify(final)])
      expect(decodeCompletion(sessions[0])).toStrictEqual(final)
      expect(provider.requests).toHaveLength(2)
      expect(provider.requests[1]?.messages.at(-1)?.content).toBe('{"answers":[{"id":"target","answer":"24"}]}')
    }).pipe(Effect.scoped, Effect.provide([layer, PlatformLive]))
  })
})
