import { Effect } from "effect"
import type { Context } from "effect"
import { classify } from "#runtime/execution/call-context.ts"
import { REDACTED, secretPatterns } from "#runtime/execution/redact.ts"
import { currentSecrets } from "#runtime/execution/registry-secrets.ts"
import { classificationEpoch } from "#runtime/store/sealed.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Client API design note rule 37 (B2): the effective classification of a run's live text has a version, the process
// epoch and the size of the run's live set. The live set also grows through backing sets, so its size is read, never a
// counter kept beside it.
const versionOf = (live: ReadonlySet<string>) => `${classificationEpoch()}:${live.size}`

// The thread's current set joined with every value the run learned. Its current identity's declarations classify its
// rows by name, so a handoff to an agent that declares a row's name secret reclassifies that row (rule 37).
export const effectiveSet = (threadId: string, live: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const values = new Set([...(yield* currentSecrets(threadId)), ...live])
    yield* classify(yield* ThreadStore.use((store) => store.getThread(threadId)), values)
    return values
  })

export interface Screen {
  // The patterns of the current classification. When the version moved since the last screen, the set is read again,
  // and again until the version held still across the read.
  readonly patterns: Effect.Effect<readonly string[]>
}

export type ScreenServices = Effect.Services<ReturnType<typeof currentSecrets>>

export const screenFor = (
  threadId: string,
  live: ReadonlySet<string>,
  context: Context.Context<ScreenServices>,
): Screen => {
  let screened: string | undefined
  let patterns: readonly string[] = []
  const reload = Effect.provideContext(effectiveSet(threadId, live), context)
  return {
    patterns: Effect.gen(function* () {
      let now = versionOf(live)
      while (screened !== now) {
        const set = yield* reload
        const after = versionOf(live)
        if (after === now) {
          patterns = secretPatterns(set)
          screened = now
        }
        now = after
      }
      return patterns
    }).pipe(Effect.orDie),
  }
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

// Rule 37: one online redactor per attempt and channel, with the literal, JSON-escaped, and sanitized forms of
// execution/redact.ts. Each release is screened under the classification current when it leaves.
export const onlineRedactor = (screen: Screen) => {
  let held = ""
  const release = (text: string, final: boolean) =>
    Effect.map(screen.patterns, (patterns) => {
      const next = scan(patterns, text, final)
      held = next.held
      return next.out
    })
  return {
    push: (delta: string) => Effect.suspend(() => release(held + delta, false)),
    flush: Effect.suspend(() => release(held, true)),
  }
}

// Owed B6: text an opening connection buffered is screened again under the classification current when it leaves.
export const rescreen = (screen: Screen, text: string) =>
  Effect.map(screen.patterns, (patterns) => scan(patterns, text, true).out)
