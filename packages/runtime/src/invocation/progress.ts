import { Effect, Predicate, Queue } from "effect"
import { LiveFrames } from "#runtime/execution/live.ts"
import type { LiveEvent, LiveSink } from "#runtime/execution/live.ts"
import { redactor, sanitize } from "#runtime/execution/redact.ts"
import { maxMessageLength } from "#runtime/invocation/result.ts"

const progressEvent = "spindle.progress"
const maxPending = 64

interface Line {
  readonly text: string
  readonly authored: boolean
  readonly screen: LiveEvent["screen"]
}

// Sends one-line status updates while run is going. The caller may be the author of the work under review, so only
// lines the agent's author wrote and tool names leave here. Model text and tool arguments never do.
export const reportProgress = <A, E, R>(run: Effect.Effect<A, E, R>, send: (line: string) => void) =>
  Effect.gen(function* () {
    // A burst drops its oldest lines, and lines still queued when the run ends are dropped with it.
    const lines = yield* Queue.sliding<Line>(maxPending)
    let authored = false
    let last = ""
    const report = Effect.fnUntraced(function* (line: Line) {
      if (authored && !line.authored) {
        return
      }
      const secrets = yield* line.screen
      if (!secrets) {
        return
      }
      const text = sanitize(redactor(secrets)(line.text)).replaceAll(/\s+/gu, " ").trim().slice(0, maxMessageLength)
      authored ||= line.authored
      if (text && text !== last) {
        last = text
        send(text)
      }
    })
    const sink: LiveSink = {
      live: true,
      publish: () => Effect.void,
      event: (_threadId, { eventType, data, screen }) => {
        if (eventType === progressEvent && typeof data === "string") {
          Queue.offerUnsafe(lines, { text: data, authored: true, screen })
        }
      },
      announce: (_threadId, { eventType, data, screen }) =>
        Effect.sync(() => {
          if (eventType === "tool_call_started" && Predicate.isObject(data) && typeof data.name === "string") {
            Queue.offerUnsafe(lines, { text: `Using ${data.name}`, authored: false, screen })
          }
        }),
      flush: () => Effect.void,
    }
    yield* Queue.take(lines).pipe(
      Effect.flatMap((line) => Effect.ignoreCause(report(line))),
      Effect.forever,
      Effect.forkScoped,
    )
    return yield* Effect.provideService(run, LiveFrames, sink)
  }).pipe(Effect.scoped)
