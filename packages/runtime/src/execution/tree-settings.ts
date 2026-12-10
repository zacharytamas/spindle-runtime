import type { LLMProviderInterface } from "@standardagents/spec"
import { Console, Duration, Effect, Function, Logger } from "effect"
import { LinkedSecrets } from "#runtime/execution/env.ts"
import { HookTimeout } from "#runtime/execution/hooks.ts"
import { mapStrings, redactor } from "#runtime/execution/redact.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import type { RootFacts } from "#runtime/store/model.ts"

// Server rule 23 and design note rules C2 and C3: a tree's execution settings live on its root, stored by the human send
// that sets them, so they outlive the process that set them. Every claim reads them as it commits.
// M7 rule 9: a send's request options outlive it too, so a claim after a restart sends what the send asked for.
const DURABLE = [
  "stepCap",
  "turnCap",
  "retries",
  "toolLimits",
  "hookLimit",
  "providerOptions",
  "responseFormat",
] as const
type Durable = Pick<ExecutionOptions, (typeof DURABLE)[number]>

// What a send stores: its settings that a process can read back, and the token of a local provider it installed. A
// provider, callbacks, loggers, and secrets stay in the process that holds them. A request option is stored as plain
// JSON with every known secret value redacted.
const storedSettings = (settings: ExecutionOptions, local: string | undefined) => {
  const stored: Record<string, unknown> = {}
  const redact = settings.secrets?.size ? redactor(settings.secrets) : undefined
  for (const key of DURABLE) {
    const value = settings[key]
    if (value !== undefined) {
      stored[key] =
        redact && (key === "providerOptions" || key === "responseFormat") ? mapStrings(value, redact, redact) : value
    }
  }
  return JSON.stringify(local === undefined ? stored : { ...stored, local })
}

// Fix round 1, item 7: each local provider a send of this process installed, by identity, so a root it pins runs that
// provider for every claim of this holder. The tokens are bounded by the providers the caller passes, not by threads.
// Follow-up item 16: a provider joins the maps only once its send's admission commits, so a refused send keeps none.
const localProviders = () => {
  const tokens = new Map<LLMProviderInterface, string>()
  const installed = new Map<string, LLMProviderInterface>()
  let next = 0
  return {
    token: (provider: LLMProviderInterface) => {
      const token = tokens.get(provider) ?? String(++next)
      const install = () => {
        tokens.set(provider, token)
        installed.set(token, provider)
      }
      return { token, install }
    },
    get: (token: unknown) => (typeof token === "string" ? installed.get(token) : undefined),
  }
}

interface Printing {
  seq: number
  secrets: Set<string> | undefined
  live: number
}

const once = (release: () => void) => {
  let done = false
  return () => {
    if (done) {
      return
    }
    done = true
    release()
  }
}

// Fix round 1, item 1: the printing set the newest send of this process gave a tree, kept by its root only while the
// tree has live work here: a send that has not returned, or a run or claim that a claim leased it to. Server rule 24:
// the entry goes with the last of them, so the map holds live trees only.
const printingSets = () => {
  const roots = new Map<string, Printing>()
  const lease = (root: string, entry: Printing) => {
    entry.live++
    return once(() => {
      if (--entry.live === 0 && roots.get(root) === entry) {
        roots.delete(root)
      }
    })
  }
  return {
    install: (root: string, seq: number, secrets: Set<string> | undefined) => {
      const entry = roots.get(root) ?? { seq: -1, secrets, live: 0 }
      if (entry.seq < seq) {
        Object.assign(entry, { seq, secrets })
      }
      roots.set(root, entry)
      return lease(root, entry)
    },
    lease: (root: string) => {
      const entry = roots.get(root)
      return entry && { secrets: entry.secrets, release: lease(root, entry) }
    },
  }
}

const noRelease = Function.constVoid

// Server rule 23 and fix round 1, items 1 and 7: what each claim of this process runs with. A send's own claim runs
// with the send's settings (rule C3). Any other claim reads its tree's root under the write lock: the stored settings
// over this process's defaults, the installed local provider on a root this holder pinned and the project's providers
// on a root a send left unpinned, and the printing set of the tree's live work in this process, or the defaults' set.
// Follow-up item 11: a server's sends store their own options only, so serve's flags stay the claimant's defaults.
export const claimSelection = (defaults: ExecutionOptions, holderId: string, persistDefaults = true) => {
  const providers = localProviders()
  const printing = printingSets()
  return {
    send: (options: ExecutionOptions) => {
      const settings = { ...defaults, ...options }
      const local = settings.provider && providers.token(settings.provider)
      const stored = storedSettings(persistDefaults ? settings : options, local?.token)
      return {
        settings,
        human: { settings: stored, scriptHolder: local ? holderId : null },
        admitted: local?.install ?? noRelease,
      }
    },
    // A send's printing set for its tree, from its admission. The send releases it when it returns.
    install: printing.install,
    // Fix round 2, item E: a lease for a send's own run on the entry its send installed.
    lease: (root: string) => printing.lease(root)?.release ?? noRelease,
    select: (root: RootFacts) => {
      const { local, ...stored }: Durable & { local?: unknown } =
        root.settings === null ? {} : JSON.parse(root.settings)
      // A root no human send configured has no settings, so it runs with the claimant's defaults, which lets a
      // command's local provider serve the work of the tree it is creating. One whose newest send installed no local
      // provider runs the project's providers.
      const pinned = root.scriptHolder === holderId ? (providers.get(local) ?? defaults.provider) : undefined
      const provider = root.settings === null ? defaults.provider : pinned
      const leased = printing.lease(root.id)
      const { provider: _, secrets: __, ...shared } = defaults
      const settings: ExecutionOptions = { ...shared, ...stored }
      const secrets = leased?.secrets ?? defaults.secrets
      return {
        settings: { ...settings, ...(provider && { provider }), ...(secrets && { secrets }) },
        release: leased?.release ?? noRelease,
      }
    },
  }
}

// Review finding 6 and follow-up items 10 and 16: the one set a run redacts with. A direct run links its call's set with
// its tree's printing set, and the set starts with every value its tree's admissions classified.
export const runSecrets = (
  settings: ExecutionOptions,
  { secrets, classified = [] }: { readonly secrets?: Set<string>; readonly classified?: readonly string[] },
) => {
  const set =
    secrets && settings.secrets && secrets !== settings.secrets
      ? new LinkedSecrets(secrets, settings.secrets)
      : (secrets ?? settings.secrets ?? new Set())
  for (const value of classified) {
    set.add(value)
  }
  return set
}

// The settings a run reads: stored tool limits become the lookup the tools call.
export const runSettings = (settings: ExecutionOptions): ExecutionOptions => {
  const limits = settings.toolLimits
  if (limits === undefined) {
    return settings
  }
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
