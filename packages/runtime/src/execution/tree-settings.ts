import { Console, Duration, Effect, Logger } from "effect"
import { HookTimeout } from "#runtime/execution/hooks.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"

// Server rule 23 and design note rules C2 and C3: a tree's execution settings live on its root, stored by the human send
// that sets them, so they outlive the process that set them. Every claim reads them as it commits.
const DURABLE = ["stepCap", "turnCap", "retries", "toolLimits", "hookLimit"] as const
type Durable = Pick<ExecutionOptions, (typeof DURABLE)[number]>

// What a send stores: its settings that a process can read back. A provider, callbacks, loggers, and secrets stay in
// the process that holds them.
export const storedSettings = (settings: ExecutionOptions) => {
  const stored: Record<string, unknown> = {}
  for (const key of DURABLE) if (settings[key] !== undefined) stored[key] = settings[key]
  return JSON.stringify(stored)
}

// A claim's settings: the root's stored settings over the claiming process's defaults. A tree with none runs with the
// defaults.
export const claimSettings = (defaults: ExecutionOptions, stored: string | null): ExecutionOptions => {
  if (stored === null) return defaults
  const read: Durable = JSON.parse(stored)
  return { ...defaults, ...read }
}

// The settings a run reads: stored tool limits become the lookup the tools call.
export const runSettings = (settings: ExecutionOptions): ExecutionOptions => {
  const limits = settings.toolLimits
  if (limits === undefined) return settings
  const named = new Map(Object.entries(limits.named ?? {}))
  return {
    ...settings,
    toolTimeout: (name) => {
      const millis = named.get(name) ?? limits.all
      return millis === undefined ? undefined : Duration.millis(millis)
    },
  }
}

// Review finding 9 and its recheck: a run reports its warnings through the loggers its claim selected, to the console
// those loggers write to. Rule 23 adds the hook time limit its settings store.
export const withRunContext =
  (settings: ExecutionOptions) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const limited =
      settings.hookLimit === undefined
        ? effect
        : Effect.provideService(effect, HookTimeout, Duration.millis(settings.hookLimit))
    const logged = settings.loggers ? Effect.provideService(limited, Logger.CurrentLoggers, settings.loggers) : limited
    return settings.console ? Effect.provideService(logged, Console.Console, settings.console) : logged
  }

// The loggers of the command that runs this, and the console they write to.
export const commandLogging = Effect.gen(function* () {
  return { loggers: yield* Effect.service(Logger.CurrentLoggers), console: yield* Effect.service(Console.Console) }
})
