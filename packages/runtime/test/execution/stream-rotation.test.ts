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
  [
    "a long value that joins the marker before it",
    [secret("abcdefgh"), secret("efghijklmn")],
    ["abcdefghijk", secret("bcdefghijkXY"), "XY tail"],
    "[redacted] tail",
  ],
  [
    "a value whose long name left before any rule held it",
    [],
    [
      "AN_ASSIGNMENT_NAME_LONGER_THAN_THE_CONTEXT = ",
      transfer("AN_ASSIGNMENT_NAME_LONGER_THAN_THE_CONTEXT", "1"),
      "1.",
    ],
    "AN_ASSIGNMENT_NAME_LONGER_THAN_THE_CONTEXT = [redacted].",
  ],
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

for (const [title, rows, steps, expected] of [
  ["a long value", [], ["see abcdefgh", secret("abcdefghijkl"), "ijkl end"], "see abcdefgh[redacted] end"],
  [
    "a short value that holds two spaces",
    [],
    ["see a  b", transfer("KEY", "a  b c"), " c end"],
    "see a  b[redacted] end",
  ],
  [
    "a long value that a second rotation extends",
    [],
    ["see abcdefgh", secret("abcdefghij"), "ij", secret("cdefghijkl"), "kl end"],
    "see abcdefgh[redacted] end",
  ],
  // The kept text is exact, so a long run of spaces inside a value still matches.
  [
    "a value that holds a long run of spaces",
    [],
    [`see a${gap}b`, secret(`a${gap}b c`), " c end"],
    `see a${gap}b[redacted] end`,
  ],
  ["a whole escaped value whose start left", [secret(";123456789")], ["&amp;", transfer("KEY", "&")], "&amp[redacted]"],
] as const) {
  it.effect(`a rotation masks what has not left of ${title}`, () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      expect(yield* streamed(id, liveOf(id, rows), steps)).toBe(expected)
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )
}

// Longer than twice the text a stream keeps.
const wide = " ".repeat(10_000)

for (const [title, rows, steps, expected] of [
  [
    "an assignment whose name was cut before an unrelated value is classified",
    [rotated],
    ["CODE", wide, secret("unrelated-secret"), "=", secret("another-secret"), "1. tail"],
    `CODE${wide}=[redacted]. tail`,
  ],
  [
    "a cut assignment whose separator left",
    [rotated],
    [`CODE = ${wide}`, secret("unrelated-secret"), "1. tail"],
    `CODE = ${wide}[redacted]. tail`,
  ],
  [
    "a cut assignment right after a long value",
    [rotated, secret("abcdefgh")],
    [`abcdefghCODE${wide}`, secret("unrelated-secret"), "=1. tail"],
    `[redacted]CODE${wide}=[redacted]. tail`,
  ],
  ["a whole value after whitespace that was cut", [], [wide, rotated, "1"], `${wide}[redacted]`],
  ["a value in prose after text that was cut", [], [`a${wide}`, rotated, "1"], `a${wide}1`],
] as const) {
  it.effect(`a rotation after more text than the stream keeps screens ${title}`, () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const released = yield* streamed(id, liveOf(id, rows), steps)
      // Without the runs of whitespace, so a failure prints one line.
      expect(released.replaceAll(wide, "~")).toBe(expected.replaceAll(wide, "~"))
    }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }))),
  )
}

// A small seeded generator, so a failure names the seed that repeats it.
const seeded = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c_1b_3c_6d) + 0x9e_37_79_b9
    return ((state ^ (state >>> 13)) >>> 0) % below
  }
}
// No unit repeats, so what left tells exactly which positions it holds.
const UNITS = [..."abcdefghijklmnopqrst0123=: \t\"'.-é😀"]

const shownIn = (text: string) => [...text.replaceAll("[redacted]", "")]

// Text that left cannot be recalled, and text once hidden stays hidden. So whatever the rotations, each release shows
// only what batch redaction shows under the rules current then, in order, and hides only what some rules hid.
it.effect("a stream rotated anywhere releases only what batch redaction shows under the rules current then", () =>
  Effect.gen(function* () {
    for (let seed = 1; seed <= 3000; seed += 1) {
      const pick = seeded(seed)
      const units = [...UNITS]
      for (let at = units.length - 1; at > 0; at -= 1) {
        const other = pick(at + 1)
        const unit = units[at] ?? ""
        units[at] = units[other] ?? ""
        units[other] = unit
      }
      // A short text can be one whole value.
      if (pick(3) === 0) {
        units.length = 1 + pick(8)
      }
      const text = units.join("")
      // A name that ends where a separator starts, so its value is an assignment's.
      const assigned = (): Row => {
        const at = units.findIndex((unit) => unit === "=" || unit === ":")
        return transfer(
          units.slice(Math.max(0, at - 1 - pick(4)), at).join("") || "NAME",
          units.slice(at + 1, at + 2 + pick(4)).join(""),
        )
      }
      const part = (least: number, most: number) => {
        const at = pick(units.length)
        return units.slice(at, at + least + pick(most - least + 1)).join("")
      }
      const value = (): Row =>
        [() => secret(part(8, 14)), () => transfer(part(2, 6), part(1, 7)), assigned][pick(3)]?.() ?? assigned()
      const live = liveOf("thread", Array.from({ length: pick(3) }, value))
      let current = rulesFor(live.values)
      let batch = redactor(live.values)(text)
      const stream = onlineRedactor({ rules: Effect.sync(() => current) })
      const hidden = new Set<string>()
      const shown: string[] = []
      const hide = () => {
        const visible = new Set(shownIn(batch))
        for (const unit of units) {
          if (!visible.has(unit)) {
            hidden.add(unit)
          }
        }
        return visible
      }
      let visible = hide()
      let rotated = false
      let whole = ""
      const check = (released: string) => {
        whole += released
        for (const unit of shownIn(released)) {
          expect(visible.has(unit), `seed ${seed} leaks ${unit}: ${JSON.stringify([text, [...live.values]])}`).toBe(
            true,
          )
          shown.push(unit)
        }
      }
      for (let at = 0; at < units.length;) {
        const size = 1 + pick(6)
        check(yield* stream.push(units.slice(at, at + size).join("")))
        at += size
        if (pick(5) === 0) {
          learnRow(live, { ...value(), origin: "thread" })
          current = rulesFor(live.values)
          batch = redactor(live.values)(text)
          visible = hide()
          rotated = true
        }
      }
      check(yield* stream.flush)
      const expected = units.filter((unit) => shown.includes(unit))
      expect(shown, `seed ${seed} order: ${JSON.stringify([text, [...live.values]])}`).toStrictEqual(expected)
      const lost = units.filter((unit) => !hidden.has(unit) && !shown.includes(unit))
      expect(lost, `seed ${seed} loses text: ${JSON.stringify([text, [...live.values]])}`).toStrictEqual([])
      if (!rotated) {
        expect(whole, `seed ${seed}`).toBe(batch)
      }
    }
  }),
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
    const prose = `${"word ".repeat(40_000)}CODE${gap}=`
    const released = yield* stream.push(`${prose}1. `)
    expect(released.length).toBeGreaterThan(prose.length - 8)
    current = { ...rules, short: { ...short, starts } }
    const all = released + (yield* stream.flush)
    // Compared in two parts, so a failure does not diff the whole text.
    expect(all.startsWith(prose.slice(0, -1))).toBe(true)
    expect(all.slice(prose.length - 8)).toBe(`${prose.slice(-8)}[redacted]. `)
    // The prose is 200,000 units. A rotation reads at most the kept context of it.
    expect(starts.reads).toBeLessThan(rules.context + 64)
  }),
)
