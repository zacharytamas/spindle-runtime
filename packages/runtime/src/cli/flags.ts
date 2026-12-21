import { Cause, Console, Data, Effect, FileSystem, Path, Runtime, Schema } from "effect"
import { Flag } from "effect/cli"
import { ThreadTerminated } from "#runtime/store/model.ts"
import { describeCause } from "#runtime/untrusted.ts"

export const note = (text: string) => Console.error(`spindle: ${text}`)

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

export class CommandFailed extends Data.TaggedError("CommandFailed") {
  override readonly [Runtime.errorReported] = false
}

export const fail = (message: string, print = note) => Effect.andThen(print(message), new CommandFailed())

export const commandErrors =
  (identify = note) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.catchCause(effect, (cause): Effect.Effect<never, E | CommandFailed> => {
      const error = Cause.squash(cause)
      if (error instanceof CommandFailed || Cause.hasInterruptsOnly(cause)) {
        return Effect.failCause(cause)
      }
      return error instanceof ThreadTerminated ? fail(error.message, identify) : fail(describeCause(error))
    })

// M4-3b fix round 2: a flag's seconds as whole milliseconds, rounded once, so every limit or deadline built from a
// duration flag holds an integer. 1.001 seconds is 1000.9999999999999 milliseconds in floating point.
export const millisOf = (seconds: number) => Math.round(seconds * 1000)

// M4-3b fix round 3: every duration flag refuses a value under 1 ms, which would end each call before its code runs, or
// past the milliseconds a deadline counts exactly, before the command starts. M4-3b fix round 4: the minimum is exact,
// so 0.0005 is refused although it rounds to 1 ms, and an accepted value is whole milliseconds from then on, so a
// definition load waits as long as a hook, a tool or a request does for the same value.
export const countableSeconds = (seconds: number) => seconds >= 0.001 && Number.isSafeInteger(millisOf(seconds))
export const secondsRange = (flag: string) => `${flag} takes a number of seconds from 0.001 to 9007199254740`
export const secondsFlag = (name: string) =>
  Flag.Finite(name).pipe(
    Flag.filter(countableSeconds, () => secondsRange(`--${name}`)),
    Flag.map((seconds) => millisOf(seconds) / 1000),
  )

export const sessionFlags = {
  sessionsDir: Flag.String("sessions-dir").pipe(
    Flag.withDescription("Absolute path to a private directory for interactive conversations."),
    Flag.optional,
  ),
  sessionTtl: secondsFlag("session-ttl").pipe(
    Flag.withDescription("Seconds to retain each interactive question or answer receipt."),
    Flag.optional,
  ),
}

export const loadTimeoutFlag = secondsFlag("load-timeout").pipe(
  Flag.withDescription("Seconds one definition file or package loader may take. The default is 30."),
  Flag.withDefault(30),
)

const PackageJson = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))

export const packageVersion = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL("../../package.json", import.meta.url))
  const { version } = yield* Schema.decodeEffect(PackageJson)(yield* fs.readFileString(file))
  return version
})

export const deliveryFlags = {
  loadTimeout: loadTimeoutFlag,
  message: Flag.String("message").pipe(Flag.withAlias("m"), Flag.withDescription("The message from the human side")),
  dir: Flag.String("dir").pipe(Flag.withDescription("The project directory that holds agents/"), Flag.withDefault(".")),
  script: Flag.String("script").pipe(
    Flag.withDescription("Answer from a JSON script of responses instead of calling the model's provider"),
    Flag.optional,
  ),
  trace: Flag.Boolean("trace").pipe(Flag.withDescription("Print each phase of each step"), Flag.withDefault(false)),
  dumpRequests: Flag.Boolean("dump-requests").pipe(
    Flag.withDescription("Print each provider request as JSON, with secret values redacted"),
    Flag.withDefault(false),
  ),
  toolTimeout: Flag.String("tool-timeout").pipe(
    Flag.withDescription(
      "Set a tool call limit in seconds. Repeat with NAME=SECONDS for a named tool. Defaults to no limit.",
    ),
    Flag.atLeast(0),
  ),
  hookTimeout: secondsFlag("hook-timeout").pipe(
    Flag.withDescription("Seconds one hook call may run before the run goes on without it. The default is 30."),
    Flag.optional,
  ),
  providerOptions: Flag.String("provider-options").pipe(
    Flag.withDescription("A JSON object of provider options for this send, over the model's and the prompt's"),
    Flag.optional,
  ),
  providerOption: Flag.String("provider-option").pipe(
    Flag.withDescription("One provider option as KEY=JSON, over --provider-options. Repeat for more keys."),
    Flag.atLeast(0),
  ),
}
