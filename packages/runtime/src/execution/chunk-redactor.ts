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

// Releases the redacted text that no later delta can change. A tail that a pattern could still grow from is held back,
// so a value split across deltas never leaves in parts. A final scan releases everything.
const scan = (patterns: readonly string[], text: string, final: boolean) => {
  if (patterns.length === 0) {
    return { out: text, held: "" }
  }
  const longest = patterns[0]?.length ?? 0
  let out = ""
  let at = 0
  while (at < text.length) {
    if (!final && text.length - at < longest && grows(patterns, text.slice(at))) {
      break
    }
    const hit = matchAt(patterns, text, at)
    if (hit === undefined) {
      out += text[at]
      at += 1
    } else {
      out += REDACTED
      at += hit.length
    }
  }
  return { out, held: text.slice(at) }
}

const SPACE = /\s/u

// M7 design note rule 19, layer A: whether text, whose non-space units span [lead, end), can still be a whole short
// spelling, or trim to one, once the rest arrives. Only those bounds are read, so a long run of spaces costs no rescan.
const mayBeWhole = (rules: ShortRules, text: string, lead: number, end: number) => {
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
    (text.length - lead <= rules.longestWhole && starts(text.slice(lead))) ||
    (end - lead <= rules.longestWhole && rules.whole.has(text.slice(lead, end)))
  )
}

// Rule 19's stage of a stream, which reads what the stage of longer values released. While the text so far could
// still be one whole short value it is all held. After that the scan releases all but its lookahead and carries its
// state across deltas, so the stream ends as redactShort ends the whole text.
const shortStage = () => {
  const state = shortState()
  let held = ""
  let whole = true
  let lead = -1
  let end = 0
  const note = (delta: string) => {
    for (let i = 0; i < delta.length; i++) {
      if (!SPACE.test(delta[i] ?? "")) {
        lead = lead < 0 ? held.length + i : lead
        end = held.length + i + 1
      }
    }
  }
  return (rules: ShortRules | undefined, delta: string, final: boolean) => {
    if (whole) {
      note(delta)
    }
    held += delta
    if (whole && rules !== undefined && held !== "") {
      if (!final && mayBeWhole(rules, held, lead, end)) {
        return ""
      }
      if (final && (rules.whole.has(held) || rules.whole.has(held.trim()))) {
        held = ""
        return REDACTED
      }
    }
    whole &&= held === ""
    if (rules === undefined) {
      const out = held
      held = ""
      // The last code point, a surrogate pair read whole.
      state.prev = [...out.slice(-2)].at(-1)?.codePointAt(0) ?? state.prev
      state.zone = undefined
      return out
    }
    const next = scanShort(rules, state, held, final)
    held = next.rest
    return next.out
  }
}

// Rule 37: one online redactor per attempt and channel, with the literal, JSON-escaped, and sanitized forms of
// execution/redact.ts. Each release is screened under the classification current when it leaves.
export const onlineRedactor = (screen: Screen) => {
  let held = ""
  let rescreened = ""
  const short = shortStage()
  const release = (text: string, final: boolean) =>
    Effect.map(screen.rules, ({ patterns, short: rules }) => {
      const next = scan(patterns, text, final)
      held = next.held
      // The short stage can hold text that an older classification screened, so what it releases is screened again,
      // with its own lookahead, so a value classified meanwhile never leaves split across two releases.
      const again = scan(patterns, rescreened + short(rules, next.out, final), final)
      rescreened = again.held
      return again.out
    })
  return {
    push: (delta: string) => Effect.suspend(() => release(held + delta, false)),
    flush: Effect.suspend(() => release(held, true)),
  }
}
