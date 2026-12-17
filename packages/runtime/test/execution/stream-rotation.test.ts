import { expect, it } from "@effect/vitest"
import { defineAgent } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { onlineRedactor, rulesFor, screenFor } from "#runtime/execution/chunk-redactor.ts"
import type { Rules, ScreenServices } from "#runtime/execution/chunk-redactor.ts"
import { currentSecrets } from "#runtime/execution/current-secrets.ts"
import { learnRow, newSecrets } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { LiveFrames } from "#runtime/execution/live.ts"
import type { LiveSink } from "#runtime/execution/live.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import type { ThreadEnv } from "#runtime/store/model.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

// M7 cleanup fix round 1: text an online redactor releases while a transfer's value rotates, or after a marker split.

const worker = defineAgent({
  name: "worker",
  sideA: { prompt: "assistant", stopOnResponse: true },
  sideB: { human: true },
})

const marker = { TOKEN: "12345678", LABEL: "cted] CODE", CODE: "1" }
const older = { OLD: "zz", CODE: "2" }
const anchor = { OLD: "zz", CODE: "secret-long-before" }
const finish = {
  type: "finish",
  finishReason: "stop",
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
} as const

// null rotates CODE to 1 between the deltas around it.
for (const [title, env, parts, expected] of [
  ["a long value split before an assignment", marker, ["12345678", " CODE=1."], "[redacted] CODE=[redacted]."],
  [
    "a short transfer beside a marker",
    { TOKEN: "12345678", LABEL: "]CODE", CODE: "1" },
    ["12345678", "CODE=1."],
    "[redacted]CODE=[redacted].",
  ],
  ["a whole value", older, ["1", null], "[redacted]"],
  ["a trimmed whole value", older, [" 1 ", null], "[redacted]"],
  ["an assignment whose name left", anchor, ["CODE=1. ", null], "CODE=[redacted]. "],
  ["an assignment whose name left in part", anchor, ["CODE=1", null, ". and 1."], "CODE=[redacted]. and 1."],
  [
    "an assignment spaced around its separator",
    anchor,
    ["CODE     =    1", null, ". and 1."],
    "CODE     =    [redacted]. and 1.",
  ],
] as const) {
  it.effect(`an immediate child's LiveFrames screen ${title} as batch redaction does`, () => {
    const frames: string[] = []
    const sink: LiveSink = {
      live: true,
      publish: (_threadId, frame) =>
        Effect.sync(() => {
          if (frame.kind === "chunk") {
            frames.push(frame.chunk)
          }
        }),
      event: () => undefined,
      announce: () => Effect.void,
      flush: () => Effect.void,
    }
    let child: ThreadState | undefined
    const rotate = async () => {
      await child?.setEnv("CODE", "1")
    }
    const chunks = parts.map((part) => (part === null ? rotate : { type: "content-delta" as const, delta: part }))
    const provider = new ScriptedProvider([{ chunks: [...chunks, finish] }])
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* ThreadSupervisor.use((s) => s.awaitQuiet(id))
      const [first] = (yield* stateAtRest(id)).children
      expect.assert(first)
      child = yield* stateAtRest(first.reference)
      yield* sendMessage(first.reference, "Ready?")
      const text = parts.filter((part) => part !== null).join("")
      expect(redactor(yield* currentSecrets(first.reference))(text)).toBe(expected)
      expect(frames.join("")).toBe(expected)
    }).pipe(
      Effect.provide(
        makeLayer({
          agent: { env },
          side: { subagents: [{ agent: "worker", immediate: true, scopedEnv: Object.keys(env) }] },
          agents: [worker],
          provider,
        }),
      ),
      Effect.provideService(LiveFrames, sink),
    )
  })
}

type Row = Omit<ThreadEnv, "origin">
const transfer = (name: string, value: string): Row => ({ name, value, type: "text", transfer: true })
const secret = (value: string): Row => ({ name: "TOKEN", value, type: "secret", transfer: false })

// One stream over a live set: a string is a delta, and a row is learned before the next step.
const streamed = (id: string, live: Secrets, steps: readonly (string | Row)[]) =>
  Effect.gen(function* () {
    const stream = onlineRedactor(screenFor(id, live.values, yield* Effect.context<ScreenServices>()))
    const parts: string[] = []
    for (const step of steps) {
      if (typeof step === "string") {
        parts.push(yield* stream.push(step))
      } else {
        learnRow(live, { ...step, origin: id })
      }
    }
    parts.push(yield* stream.flush)
    return parts.join("")
  })

const liveOf = (id: string, rows: readonly Row[]) => {
  const live = newSecrets()
  for (const row of rows) {
    learnRow(live, { ...row, origin: id })
  }
  return live
}

for (const [title, rows, input, expected] of [
  [
    "overlapping long values followed by a separate match",
    [secret("abcdefgh"), secret("efghijklmn"), secret("ijklmnop"), secret("qrstuvwx")],
    "before abcdefghijklmnopqrstuvwx after",
    "before [redacted][redacted] after",
  ],
  [
    "a partial overlap that never completes",
    [secret("abcdefgh"), secret("efghijklmn")],
    "abcdefghijk!",
    "[redacted]ijk!",
  ],
  [
    "a transferred value that also names an assignment",
    [transfer("LABEL", "ID"), transfer("ID", "1")],
    'ID=1 LABEL=ID=1 {"ID":"1"} GRID=1 ID=10',
    '[redacted]=[redacted] LABEL=[redacted]=[redacted] {"[redacted]":"[redacted]"} GRID=1 [redacted]=10',
  ],
  [
    "a sanitized value below the two-character prose limit",
    [transfer("CODE", "x\u007F")],
    "plain x, CODE=x.",
    "plain x, CODE=[redacted].",
  ],
  [
    "a short token that starts at the closing bracket",
    [transfer("LABEL", "]CODE"), transfer("CODE", "1"), secret("12345678")],
    "12345678CODE=1.",
    "[redacted]CODE=[redacted].",
  ],
  [
    "a short token that ends at the opening bracket",
    [transfer("LABEL", "ok["), secret("12345678")],
    "ok12345678",
    "ok[redacted]",
  ],
  [
    "an assignment after a long value",
    [transfer("CODE", "1"), secret("12345678"), secret("cted] CODE")],
    "12345678 CODE=1.",
    "[redacted] CODE=[redacted].",
  ],
  [
    "an equal-length pattern crossing the assignment",
    [transfer("CODE", "1"), secret("12345678"), secret("cted]COD")],
    "12345678CODE=1.",
    "[redacted]CODE=[redacted].",
  ],
  [
    "an independent long value",
    [transfer("CODE", "1"), secret("12345678"), secret("abcdefgh"), secret("cted]abc")],
    "12345678abcdefgh",
    "[redacted][redacted]",
  ],
  [
    "the input after it",
    [transfer("AAAAAAAA", "1"), secret("redacted"), secret("12345678")],
    "12345678.",
    "[redacted].",
  ],
] as const) {
  it.effect(`batch and stream agree at every split for ${title}`, () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const live = liveOf(id, rows)
      expect(redactor(live.values)(input)).toBe(expected)
      for (let at = 0; at <= input.length; at += 1) {
        expect(yield* streamed(id, live, [input.slice(0, at), input.slice(at)]), `split at ${at}`).toBe(expected)
      }
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )
}

const gap = " ".repeat(1024)
const rotated = transfer("CODE", "1")
const longCode = [transfer("OLD", "zz"), transfer("CODE", "secret-long-before")]

for (const [title, rows, steps, expected] of [
  [
    "an already masked prefix of a partial overlap",
    [secret("abcdefgh"), secret("efghijklmn")],
    ["abcdefghijk", rotated, "!"],
    "[redacted]ijk!",
  ],
  ["a held whole value", [transfer("OLD", "zz"), transfer("CODE", "2")], ["1", rotated], "[redacted]"],
  ["a held trimmed whole value", [transfer("OLD", "zz"), transfer("CODE", "2")], [" 1 ", rotated], "[redacted]"],
  ["a value whose name left", longCode, ["CODE=1. ", rotated], "CODE=[redacted]. "],
  ["a value whose name left in part", longCode, ["CODE=1", rotated, ". and 1."], "CODE=[redacted]. and 1."],
  [
    "a value after long whitespace",
    longCode,
    [`CODE${gap}=${gap}1`, rotated, ". and 1."],
    `CODE${gap}=${gap}[redacted]. and 1.`,
  ],
  ["a quoted value", longCode, ['CODE="1" a', rotated, "nd 1."], 'CODE="[redacted]" and 1.'],
  ["a JSON value", longCode, ['{"CODE": "1"} ', rotated, "and 1."], '{"CODE": "[redacted]"} and 1.'],
  [
    "a value whose name left with no short transfer",
    [transfer("CODE", "secret-long-before"), secret("1-long-secret")],
    ["CODE=1", rotated],
    "CODE=[redacted]",
  ],
  ["a one-character value alone in prose", longCode, ["We have 1", rotated, " here."], "We have 1 here."],
] as const) {
  it.effect(`a transfer that rotates short before flush screens ${title} as batch redaction does`, () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const live = liveOf(id, rows)
      const released = yield* streamed(id, live, steps)
      const input = steps.filter((step) => typeof step === "string").join("")
      expect(redactor(live.values)(input)).toBe(expected)
      expect(released).toBe(expected)
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )
}

it.effect("released leading whitespace leaves a buffered value eligible for whole-value screening", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const live = liveOf(id, [transfer("OLD", "zz"), transfer("CODE", "2")])
    const released = yield* streamed(id, live, [`${gap}1`, rotated])
    expect(released.trimStart()).toBe("[redacted]")
  }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
)

// Counts the positions a scan reads.
class Counted extends Set<number | undefined> {
  reads = 0
  override has(point: number | undefined) {
    this.reads += 1
    return super.has(point)
  }
}

it.effect("rules that change read back a bounded end of the released text, however long it was", () =>
  Effect.gen(function* () {
    const before = liveOf("thread", longCode)
    const after = liveOf("thread", [...longCode, rotated])
    const rules = rulesFor(after.values)
    const { short } = rules
    expect.assert(short)
    const starts = new Counted(short.starts)
    let current: Rules = rulesFor(before.values)
    const stream = onlineRedactor({ rules: Effect.sync(() => current) })
    const prose = `${"word ".repeat(40_000)}CODE${" ".repeat(100_000)}=`
    const released = yield* stream.push(`${prose}1. `)
    expect(released.length).toBeGreaterThan(prose.length - 8)
    current = { ...rules, short: { ...short, starts } }
    const all = released + (yield* stream.flush)
    // Compared in two parts, so a failure does not diff the whole text.
    expect(all.startsWith(prose.slice(0, -1))).toBe(true)
    expect(all.slice(prose.length - 8)).toBe(`${prose.slice(-8)}[redacted]. `)
    expect(starts.reads).toBeLessThan(64)
  }),
)
