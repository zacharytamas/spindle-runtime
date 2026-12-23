import { Effect } from "effect"
import type { Context } from "effect"
import { currentSecrets } from "#runtime/execution/current-secrets.ts"
import {
  pointBefore,
  REDACTED,
  scanLong,
  scanShort,
  secretPatterns,
  shortRules,
  shortState,
} from "#runtime/execution/redact.ts"
import type { Range, ShortRules, ShortState } from "#runtime/execution/redact.ts"
import { classificationEpoch } from "#runtime/store/sealed.ts"
import { everyIndex, someIndex } from "#runtime/untrusted.ts"

// Client API design note rule 37 (B2): the effective classification of a run's live text has a version, the process
// epoch and the size of the run's live set. The live set also grows through backing sets, so its size is read, never a
// counter kept beside it.
const versionOf = (live: ReadonlySet<string>) => `${classificationEpoch()}:${live.size}`

// The thread's current set, which its current identity's declarations classify by name, joined with every value the
// run learned (rule 37).
export const effectiveSet = (threadId: string, live: ReadonlySet<string>) =>
  Effect.map(currentSecrets(threadId), (values) => new Set([...values, ...live]))

export interface Rules {
  readonly patterns: readonly string[]
  readonly short: ShortRules | undefined
  // How many units of the text that left a stream keeps, for later rules to read again.
  readonly context: number
}

export interface Screen {
  // The patterns of the current classification and its short transferred values (M7 design note rule 19). When the
  // version moved since the last screen, the set is read again, and again until the version held still across the read.
  readonly rules: Effect.Effect<Rules>
}

export type ScreenServices = Effect.Services<ReturnType<typeof currentSecrets>>

// Enough released text for a credential or a name that is classified only after its start left, such as a PEM key.
const RETAINED = 4096

// Every match of the current rules fits too, however long, with the punctuation between a name and its value.
const contextOf = (patterns: readonly string[], short: ShortRules | undefined) =>
  Math.max(RETAINED, patterns[0]?.length ?? 0, (short?.names[0]?.length ?? 0) + RETAINED)

export const rulesFor = (set: ReadonlySet<string>): Rules => {
  const patterns = secretPatterns(set)
  const short = shortRules(set)
  return { patterns, short, context: contextOf(patterns, short) }
}

// Short rules with the same names and spellings as before.
const sameShort = (before: ShortRules | undefined, after: ShortRules | undefined) => {
  if (before === undefined || after === undefined || before.anchors.size !== after.anchors.size) {
    return before === after
  }
  for (const [name, spellings] of before.anchors) {
    const others = after.anchors.get(name)
    if (others?.length !== spellings.length || someIndex(spellings, (spelling, at) => others[at] !== spelling)) {
      return false
    }
  }
  return true
}

// A stream keeps its scan across a version that changed no rule.
const sameRules = (before: Rules, after: Rules) =>
  before.patterns.length === after.patterns.length &&
  everyIndex(before.patterns, (pattern, at) => after.patterns[at] === pattern) &&
  sameShort(before.short, after.short)

export const screenFor = (
  threadId: string,
  live: ReadonlySet<string>,
  context: Context.Context<ScreenServices>,
): Screen => {
  let screened: string | undefined
  let current = rulesFor(new Set())
  const reload = Effect.provideContext(effectiveSet(threadId, live), context)
  const rules = Effect.gen(function* () {
    let now = versionOf(live)
    while (screened !== now) {
      const set = yield* reload
      const after = versionOf(live)
      if (after === now) {
        const next = rulesFor(set)
        current = sameRules(current, next) ? current : next
        screened = now
      }
      now = after
    }
    return current
  }).pipe(Effect.orDie)
  return { rules }
}

const SPACE = /\s/u
const NON_SPACE = /\S/u

// Layer A's reading of a view's text as it grows: where its first non-space unit starts and its last ends, and the text
// from lead, and from lead to end, while each is short enough to be a whole short spelling. So a long run of spaces is
// read once, never again.
interface Bounds {
  lead: number
  end: number
  span: string | undefined
  core: string | undefined
}

// Notes text appended to a view at offset, where longest is the length of the longest whole short spelling.
const note = (bounds: Bounds, added: string, offset: number, longest: number) => {
  let last = added.length - 1
  while (last >= 0 && SPACE.test(added[last] ?? "")) {
    last -= 1
  }
  if (last < 0 && bounds.lead < 0) {
    return
  }
  const from = bounds.lead < 0 ? added.search(NON_SPACE) : 0
  bounds.lead = bounds.lead < 0 ? offset + from : bounds.lead
  // A span already too long stays so, and leaves every later end too far from lead to matter.
  const span = bounds.span === undefined ? undefined : bounds.span + added.slice(from)
  if (last >= 0) {
    bounds.end = offset + last + 1
    bounds.core = span?.slice(0, bounds.end - bounds.lead)
  }
  bounds.span = span !== undefined && span.length <= longest ? span : undefined
}

// M7 design note rule 19, layer A: whether text can still be a whole short spelling, or trim to one, once the rest
// arrives. Text is read only while it is that short.
const mayBeWhole = (rules: ShortRules, text: string, { lead, span, core }: Bounds) => {
  if (lead < 0) {
    return true
  }
  const starts = (part: string) => {
    for (const spelling of rules.whole) {
      if (spelling.startsWith(part)) {
        return true
      }
    }
    return false
  }
  return (
    (text.length <= rules.longestWhole && starts(text)) ||
    (span !== undefined && starts(span)) ||
    (core !== undefined && rules.whole.has(core))
  )
}

// The input that has not left, after its first gone units, which left under earlier rules and are read again. When
// marked, what left ended with a marker, so a match that reaches back into it needs no marker of its own. text is
// clear of long matches, rest could still grow into one, and masks are ranges of rest.
interface View {
  readonly rules: Rules
  text: string
  rest: string
  gone: number
  readonly marked: boolean
  // Whether a match reached from the gone units into what leaves.
  crossed: boolean
  masks: readonly Range[]
  readonly bounds: Bounds
}

const viewOf = (rules: Rules, input: string, gone = 0, marked = false, masks: readonly Range[] = []): View => ({
  rules,
  text: "",
  rest: input,
  gone,
  marked,
  crossed: false,
  masks,
  bounds: { lead: -1, end: 0, span: "", core: undefined },
})

const pass = (view: View, units: number) => {
  view.gone = Math.max(0, view.gone - units)
}

type Finish = (view: View, text: string) => string

// A long match ends the preceding span. Finish its short scan and emit the entire marker before starting another span,
// so neither the marker nor any part of it ever enters either matcher. A range whose marker has left, or that ends
// inside the text that has left, emits none.
const extend = (view: View, final: boolean, finish: Finish) => {
  const { rest, masks } = view
  const { ranges, stop } = scanLong(view.rules.patterns, rest, final, masks)
  let out = ""
  let from = 0
  let carried: Range | undefined
  for (const { start, end, shown } of ranges) {
    const span = view.text + rest.slice(from, start)
    out += finish(view, span)
    view.text = ""
    pass(view, span.length)
    const passes = end - start > view.gone
    // A marker that left does not hide the text before it, where this match can start.
    const crosses = passes && view.gone > 0
    view.crossed ||= crosses
    out += passes && !shown && !(crosses && view.marked) ? REDACTED : ""
    from = Math.min(end, stop)
    pass(view, from - start)
    carried = end > stop ? { start: 0, end: end - stop, shown: shown || passes } : undefined
  }
  const added = rest.slice(from, stop)
  view.text += added
  view.rest = rest.slice(stop)
  view.masks = [
    ...(carried ? [carried] : []),
    ...masks.flatMap((mask) =>
      mask.start < stop ? [] : [{ ...mask, start: mask.start - stop, end: mask.end - stop }],
    ),
  ]
  return { out, added }
}

const BMP = 0xff_ff

// The end of the original text that has left, at least the rules' context once read. What was cut before it passed both
// stages as the stream's text does, so state and masks are what it leaves them, such as a name whose value is still to
// come. It is cut when it reaches twice the context, so keeping it costs each unit a constant.
const makeTail = () => {
  let text = ""
  let state = shortState()
  let masks: readonly Range[] = []
  // Whether only whitespace was cut, so the whole text can still trim to one value.
  let whole = true
  const reset: Finish = () => {
    state = shortState()
    return ""
  }
  const cut = (rules: Rules) => {
    const end = text.length - rules.context
    if (end <= 0) {
      return
    }
    const from = (text.codePointAt(end - 1) ?? 0) > BMP ? end - 1 : end
    const view = viewOf(rules, text.slice(0, from), 0, false, masks)
    extend(view, false, reset)
    // Text that a stage has not decided stays.
    let held = ""
    if (rules.short === undefined) {
      state = { prev: pointBefore(view.text, view.text.length) ?? state.prev, zone: undefined }
    } else {
      held = scanShort(rules.short, state, view.text, false).rest
    }
    masks = view.masks.map((mask) => ({ ...mask, start: mask.start + held.length, end: mask.end + held.length }))
    const kept = held + view.rest + text.slice(from)
    whole &&= !NON_SPACE.test(text.slice(0, text.length - kept.length))
    text = kept
  }
  return {
    add: (left: string, rules: Rules) => {
      text += left
      if (text.length > 2 * rules.context) {
        cut(rules)
      }
    },
    read: (rules: Rules) => {
      cut(rules)
      return { text, state: { ...state }, masks, whole }
    },
  }
}

// Rule 19's stage of a stream, which reads the view's text from where it last released. While only whitespace has left
// and the text so far could still be one whole short value, it is all held. After that the scan releases all but its
// lookahead and carries its state across releases, so the stream ends as redactShort ends the whole text. Returns what
// leaves and how many units of the view's text it covers. The first gone units have left, so they are read and never
// returned.
const shortStage = () => {
  let state = shortState()
  let whole = true
  // Starts again at the kept end of the text that left, from the state the text before it leaves.
  const replay = (before: ShortState, all: boolean) => {
    state = before
    whole = all
  }
  const scan = (view: View, text: string, final: boolean) => {
    const { rules, gone, marked } = view
    const { short } = rules
    const skip = Math.min(gone, text.length)
    if (short === undefined) {
      return { out: text.slice(skip), used: text.length }
    }
    const { out, rest, crossed } = scanShort(short, state, text, final, skip, marked)
    view.crossed ||= crossed
    return { out, used: text.length - rest.length }
  }
  const finish: Finish = (view, text) => {
    const { out } = scan(view, text, true)
    replay(shortState(), false)
    return out
  }
  const release = ({ short }: Rules, view: View, added: string, final: boolean) => {
    const { text } = view
    if (whole && short !== undefined && text !== "") {
      note(view.bounds, added, text.length - added.length, short.longestWhole)
      if (!final && mayBeWhole(short, text, view.bounds)) {
        return { out: "", used: 0 }
      }
      if (final && (short.whole.has(text) || short.whole.has(text.trim()))) {
        view.crossed ||= view.gone > 0
        return { out: view.marked && view.gone > 0 ? "" : REDACTED, used: text.length }
      }
    }
    const { out, used } = scan(view, text, final)
    whole &&= !NON_SPACE.test(text.slice(0, used))
    return { out, used }
  }
  return { replay, release, finish }
}

// Rule 37: one online redactor per attempt and channel, with the literal, JSON-escaped, and sanitized forms of
// execution/redact.ts. The input it has not released is kept as it arrived, and every release decides it afresh under
// the classification current when it leaves, masking overlapping long values together before applying rule 19.
// When the rules change, both stages start again at the kept end of the text that left. So a value or a name that the
// new rules first classify is recognized although its start has left, and what is left of the match is masked.
export const onlineRedactor = (screen: Screen) => {
  let view: View | undefined
  let marked = false
  let joins = false
  const tail = makeTail()
  const short = shortStage()
  const replay = (rules: Rules, { text, rest, gone, masks }: View) => {
    const kept = tail.read(rules)
    const skip = kept.text.length
    short.replay(kept.state, kept.whole)
    // What a marker that left covers stays covered.
    const covers = masks.flatMap((mask) => (mask.shown ? [skip + text.length + mask.end - gone] : []))
    const cover = covers.length > 0 ? [{ start: skip - 1, end: Math.max(...covers), shown: true }] : []
    return viewOf(rules, kept.text + (text + rest).slice(gone), skip, marked, [...kept.masks, ...cover])
  }
  const release = (delta: string, final: boolean) =>
    Effect.map(screen.rules, (rules) => {
      if (view === undefined) {
        view = viewOf(rules, "")
      } else if (view.rules !== rules) {
        view = replay(rules, view)
      }
      view.rest += delta
      const input = view.text + view.rest
      const { gone } = view
      const { out, added } = extend(view, final, short.finish)
      const last = short.release(rules, view, added, final)
      joins = view.crossed
      view.crossed = false
      if (last.used > 0) {
        const held = view.text.slice(last.used)
        const masks = view.masks.map((mask) => ({
          ...mask,
          start: mask.start + held.length,
          end: mask.end + held.length,
        }))
        pass(view, last.used)
        view = viewOf(rules, held + view.rest, view.gone, view.marked, masks)
      }
      const left = input.length - view.text.length - view.rest.length
      if (left > gone) {
        tail.add(input.slice(gone, left), rules)
      }
      const released = out + last.out
      marked = released === "" ? marked : released.endsWith(REDACTED)
      return released
    })
  return {
    push: (delta: string) => Effect.suspend(() => release(delta, false)),
    flush: Effect.suspend(() => release("", true)),
    // Whether the last output continues a match that began in text that left before it.
    joins: () => joins,
    // Forgets the text that has not left, and returns whether there was any.
    drop: () => {
      if (view === undefined || view.text.length + view.rest.length <= view.gone) {
        return false
      }
      view = viewOf(view.rules, "")
      return true
    },
  }
}
