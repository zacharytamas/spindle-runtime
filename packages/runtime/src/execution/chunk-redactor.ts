import { Effect } from "effect"
import type { Context } from "effect"
import { currentSecrets } from "#runtime/execution/current-secrets.ts"
import { REDACTED, scanShort, secretPatterns, shortRules, shortState } from "#runtime/execution/redact.ts"
import type { ShortRules } from "#runtime/execution/redact.ts"
import { classificationEpoch } from "#runtime/store/sealed.ts"
import { someIndex } from "#runtime/untrusted.ts"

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
}

export interface Screen {
  // The patterns of the current classification and its short transferred values (M7 design note rule 19). When the
  // version moved since the last screen, the set is read again, and again until the version held still across the read.
  readonly rules: Effect.Effect<Rules>
}

export type ScreenServices = Effect.Services<ReturnType<typeof currentSecrets>>

export const screenFor = (
  threadId: string,
  live: ReadonlySet<string>,
  context: Context.Context<ScreenServices>,
): Screen => {
  let screened: string | undefined
  let current: Rules = { patterns: [], short: undefined }
  const reload = Effect.provideContext(effectiveSet(threadId, live), context)
  const rules = Effect.gen(function* () {
    let now = versionOf(live)
    while (screened !== now) {
      const set = yield* reload
      const after = versionOf(live)
      if (after === now) {
        current = { patterns: secretPatterns(set), short: shortRules(set) }
        screened = now
      }
      now = after
    }
    return current
  }).pipe(Effect.orDie)
  return { rules }
}

// Whether a pattern could still match from the start of the tail once more text arrives.
const grows = (patterns: readonly string[], tail: string) =>
  someIndex(patterns, (pattern) => pattern.length > tail.length && pattern.startsWith(tail))

// The longest pattern that matches at the position. Patterns are sorted longest first.
const matchAt = (patterns: readonly string[], text: string, at: number) =>
  patterns.find((pattern) => text.startsWith(pattern, at))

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

// What the stage of longer values decided over the pending input under one classification: the text it leaves, how many
// input units that covers and the input past them, where each match's marker starts in the text and where the match ends
// in the input, and layer A's reading of the text.
interface View {
  readonly rules: Rules
  text: string
  used: number
  rest: string
  readonly marks: { readonly at: number; readonly end: number }[]
  readonly bounds: Bounds
}

// M7 cleanup fix round 1, finding 1: the rest of a marker whose start has left begins the text as decided. It stands
// for no input of its own, so no pattern reads it again.
const viewOf = (rules: Rules, carry: string, input: string): View => ({
  rules,
  text: carry,
  used: 0,
  rest: input,
  marks: carry === "" ? [] : [{ at: carry.length - REDACTED.length, end: 0 }],
  bounds: { lead: -1, end: 0, span: "", core: undefined },
})

// Decides the view's rest and returns the text that adds. A tail that a pattern could still grow from is held back, so a
// value split across deltas never leaves in parts, and no decision reads text that has not arrived. A final scan decides
// everything.
const extend = (view: View, final: boolean) => {
  const { rules, rest } = view
  const { patterns } = rules
  const longest = patterns[0]?.length ?? 0
  let added = ""
  let copied = 0
  let at = 0
  while (at < rest.length && patterns.length > 0) {
    if (!final && rest.length - at < longest && grows(patterns, rest.slice(at))) {
      break
    }
    const hit = matchAt(patterns, rest, at)
    if (hit === undefined) {
      at += 1
    } else {
      added += rest.slice(copied, at)
      view.marks.push({ at: view.text.length + added.length, end: view.used + at + hit.length })
      added += REDACTED
      at += hit.length
      copied = at
    }
  }
  at = patterns.length > 0 ? at : rest.length
  added += rest.slice(copied, at)
  view.text += added
  view.used += at
  view.rest = rest.slice(at)
  return added
}

// Where the input resumes once the short stage has released the view's text up to stop. A stop inside a marker leaves
// the rest of the marker to come first, as plain text.
const resume = (view: View, stop: number) => {
  let input = 0
  let from = 0
  for (const mark of view.marks) {
    if (mark.at >= stop) {
      break
    }
    const after = mark.at + REDACTED.length
    if (stop < after) {
      return { at: mark.end, carry: REDACTED.slice(stop - mark.at) }
    }
    input = mark.end
    from = after
  }
  return { at: input + stop - from, carry: "" }
}

// Rule 19's stage of a stream, which reads the view's text from where it last released. While nothing has left and the
// text so far could still be one whole short value, it is all held. After that the scan releases all but its lookahead
// and carries its state across releases, so the stream ends as redactShort ends the whole text. Returns what leaves and
// how many units of the view's text it covers. M7 cleanup fix round 1, finding 2: a whole value stays possible until
// text leaves.
const shortStage = () => {
  const state = shortState()
  let whole = true
  const scan = (rules: ShortRules | undefined, text: string, final: boolean) => {
    if (rules === undefined) {
      // The last code point, a surrogate pair read whole.
      state.prev = [...text.slice(-2)].at(-1)?.codePointAt(0) ?? state.prev
      state.zone = undefined
      return { out: text, used: text.length }
    }
    const next = scanShort(rules, state, text, final)
    return { out: next.out, used: text.length - next.rest.length }
  }
  return (rules: ShortRules | undefined, view: View, added: string, final: boolean) => {
    const { text } = view
    if (whole && rules !== undefined && text !== "") {
      note(view.bounds, added, text.length - added.length, rules.longestWhole)
      if (!final && mayBeWhole(rules, text, view.bounds)) {
        return { out: "", used: 0 }
      }
      if (final && (rules.whole.has(text) || rules.whole.has(text.trim()))) {
        return { out: REDACTED, used: text.length }
      }
    }
    const result = scan(rules, text, final)
    whole &&= result.used === 0
    return result
  }
}

// Rule 37: one online redactor per attempt and channel, with the literal, JSON-escaped, and sanitized forms of
// execution/redact.ts. The input it has not released is kept as it arrived, and every release decides it afresh under
// the classification current when it leaves, longer values first and then rule 19 over what they leave, as redactor
// does. Only while nothing leaves and the classification holds still does a release extend the last one's decisions.
// M7 cleanup fix round 1, finding 1: the rest of a marker whose start left is kept apart from that input.
export const onlineRedactor = (screen: Screen) => {
  let carry = ""
  let input = ""
  let view: View | undefined
  const short = shortStage()
  const release = (delta: string, final: boolean) =>
    Effect.map(screen.rules, (rules) => {
      input += delta
      let current = view
      if (current?.rules === rules) {
        current.rest += delta
      } else {
        current = viewOf(rules, carry, input)
      }
      const added = extend(current, final)
      const { out, used } = short(rules.short, current, added, final)
      view = used === 0 ? current : undefined
      if (used > 0) {
        const next = resume(current, used)
        carry = next.carry
        input = input.slice(next.at)
      }
      return out
    })
  return {
    push: (delta: string) => Effect.suspend(() => release(delta, false)),
    flush: Effect.suspend(() => release("", true)),
  }
}
