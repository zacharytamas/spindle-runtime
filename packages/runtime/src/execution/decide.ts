import type {
  DecideOptions,
  DecisionProviderFactory,
  DecisionProviderInterface,
  DecisionQuestions,
  DecisionRequest,
  DecisionResult,
  ProviderFactoryConfig,
} from "@standardagents/spec"
import { Context, Data, Effect, Predicate, Result } from "effect"
import { FetchHttpClient } from "effect/http"
import { joinedSignal, untilChainAbort } from "#runtime/execution/abort-link.ts"
import { spanned } from "#runtime/execution/call-context.ts"
import { liveEnv } from "#runtime/execution/config-snapshot.ts"
import { answersRequest, expectedOf, plainJson, screen } from "#runtime/execution/decide-receipt.ts"
import { loadThreadSecrets, recordSecret } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { classifiedText, mapStrings, redactor } from "#runtime/execution/redact.ts"
import type { StateContext } from "#runtime/execution/thread-state.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import { coerce } from "#runtime/providers/config.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { INSTANCE_ORIGIN, invalid, SecretInValue } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import type { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

// Design note rules 41 to 43: decide is a call, not a turn. It holds no message store, so it cannot read or write
// history, run a tool, or start a turn. It reads thread rows for credentials and liveness only.

class DecisionSecret extends SecretInValue {
  override get message() {
    return "A decision request or result holds a secret of this thread, so Spindle refused it"
  }
}

// A provider's failure, which reaches the caller as text only, after the receipt screen.
class DecisionFailed extends Data.TaggedError("DecisionFailed")<{ readonly message: string }> {}

class Thrown extends Data.TaggedError("Thrown")<{ readonly cause: unknown }> {}

// The caller's signal ended the call. Fix round 1, F5: the rejection carries fixed text only, never the signal's reason,
// its cause or its stack, which the caller still holds on its own signal.
class DecisionAborted extends Data.TaggedError("DecisionAborted") {
  override get message() {
    return "The caller's signal aborted this decision"
  }
}

// Rule 42 and fix rounds 1 and 2, F9: of the run store a decision has one operation, its crossing's full set. It reads
// thread rows for credentials, and the registry's facts, and it holds no message store and no run store operation that
// reads or changes history, so neither can compile.
class CrossingSet extends Context.Service<CrossingSet, Pick<Context.Service.Shape<typeof RunStore>, "fullSet">>()(
  "spindle/decide/CrossingSet",
) {}
type Services = Registry | ThreadStore | CrossingSet

// The members of a handle's bridge that a decision uses.
interface Caller {
  readonly read: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<A>
  readonly check: () => void
  readonly origin: WriteOrigin
}

// F9: a handle's bridge, which runs any store's effect, narrowed to what a decision may use.
export const decisionCaller = (
  bridge: Omit<Caller, "read"> & {
    readonly read: <A, E>(effect: Effect.Effect<A, E, Registry | Stores>) => Promise<A>
  },
): Caller => ({
  read: (effect) =>
    bridge.read(
      Effect.provideServiceEffect(
        effect,
        CrossingSet,
        RunStore.useSync(({ fullSet }) => ({ fullSet })),
      ),
    ),
  check: bridge.check,
  origin: bridge.origin,
})

// The parts of a handle's state that a decision reads. Its services are not among them.
type DecisionState = Pick<
  StateContext,
  "thread" | "secrets" | "classification" | "authority" | "chain" | "call" | "callback" | "promptCallback"
>

// The handle's live secret set with every row of its thread learned. A relayed handle classifies with its target's
// declarations into its source's set (rule C18), so it covers both sides of the crossing.
const learned = (state: DecisionState, origin: WriteOrigin): Effect.Effect<Secrets, unknown, Services> =>
  state.classification
    ? Effect.map(state.classification, ({ secrets }) => secrets)
    : loadThreadSecrets(state.thread.id, state.secrets, origin)

// Fix round 1, F3: the set each screen reads, at the screen. A relayed handle's is the full set of its crossing, read in
// one transaction: the live set and the rows of its target and of every thread of its chain, so a value that another
// handle or process classified on the source or an intermediate thread is caught too (rules C36 and C43). A local
// handle reads its own thread's rows again.
const screenSet = (state: DecisionState, origin: WriteOrigin) =>
  state.authority === undefined
    ? Effect.map(learned(state, origin), ({ values }): ReadonlySet<string> => values)
    : CrossingSet.use((rows) => rows.fullSet(origin))

// Rule 41 and defect 15: a slot's own row wins, then the live instance value, then the factory's literal default, which
// package code chose and so has no origin (brief decision 1). Fix round 2, F1: a row's origin is the thread that chose its
// value, which propagation and transfer keep, or null when it cannot be told.
const slotValue = (secrets: Secrets, slot: Record<string, unknown>, origin: WriteOrigin) =>
  Effect.gen(function* () {
    const name = slot.defaultEnv
    if (typeof name === "string") {
      const row = yield* secrets.threadEnv(name, origin)
      if (row) {
        return { value: row.value as unknown, from: [row.origin], name }
      }
      const value = yield* liveEnv(name)
      if (value !== undefined) {
        return { value: value as unknown, from: [INSTANCE_ORIGIN], name: `instance:${name}` }
      }
    }
    return { value: slot.default, from: [], name: undefined }
  })

// F1: every environment-backed destination and credential of one call comes from one origin, in both directions. An
// origin that cannot be told matches none, not even another unknown one.
const oneOrigin = (origins: readonly (string | null)[]) =>
  origins.length < 2 || (!origins.includes(null) && new Set(origins).size === 1)

// Rule 28's exception: the factory arrives with its call, so its slots are read live here, outside any transaction.
const resolveSlots = Effect.fnUntraced(function* (
  factory: DecisionProviderFactory,
  secrets: Secrets,
  origin: WriteOrigin,
) {
  const slots: unknown = factory.configSlots
  const config: Record<string, unknown> = {}
  const origins: (string | null)[] = []
  const missing: string[] = []
  for (const [key, slot] of Predicate.isObject(slots) ? Object.entries(slots) : []) {
    if (!Predicate.isObject(slot)) {
      continue
    }
    const found = yield* slotValue(secrets, slot, origin)
    if (found.value === undefined) {
      if (slot.required === true) {
        missing.push(typeof slot.defaultEnv === "string" ? slot.defaultEnv : key)
      }
      continue
    }
    if (slot.type === "secret" && typeof found.value === "string") {
      recordSecret(secrets.values, found.name ?? key, found.value)
    }
    if (slot.type === "secret" || slot.type === "url") {
      origins.push(...found.from)
    }
    config[key] = coerce(found.value, slot.type)
  }
  if (missing.length > 0) {
    return yield* new SetupError({ message: `The decision provider has no value for ${missing.join(", ")}` })
  }
  if (!oneOrigin(origins)) {
    return yield* new SetupError({
      message:
        "The decision provider's destinations and credentials resolve from different scopes, so nothing was sent",
    })
  }
  return config
})

// Rule 41 and defect 16: string values are redacted in place, and a key that holds a secret refuses the request, since a
// rewritten identifier would change the answer's identity. A refused key also rules out a collision after redaction.
const screenRequest = <Q extends DecisionQuestions>(options: DecideOptions<Q>, values: ReadonlySet<string>) => {
  const redact = redactor(values)
  let classified = false
  const screened = mapStrings({ context: options.context, questions: options.questions }, redact, (key) => {
    if (redact(key) !== key) {
      classified = true
    }
    return key
  })
  return classified ? Effect.fail(new DecisionSecret()) : Effect.succeed({ model: options.model, ...screened })
}

const isDecisionProvider = (value: unknown): value is DecisionProviderInterface =>
  Predicate.isObject(value) && value.kind === "decision" && typeof value.decide === "function"

// Fix round 2, F4: a factory's error text reaches the caller, so a classified value in it refuses the call whole.
const build = (factory: DecisionProviderFactory, config: ProviderFactoryConfig, values: ReadonlySet<string>) =>
  Effect.try({
    try: (): unknown => factory(config),
    catch: (cause) => {
      const text = describeCause(cause)
      return classifiedText(values)(text)
        ? new DecisionSecret()
        : new SetupError({ message: `The decision provider factory threw: ${text}` })
    },
  }).pipe(
    Effect.filterOrFail(
      isDecisionProvider,
      () => new SetupError({ message: "The decision provider must declare kind 'decision' and have a decide method" }),
    ),
  )

// The caller's signal ends the call, which interrupts it and so aborts the provider's signal. A signal that aborted
// before the listener was added ends the call at once. The listener is removed when the call ends.
const callerAbort = (signal: AbortSignal) =>
  Effect.callback<never, DecisionAborted>((resume) => {
    const abort = () => resume(Effect.fail(new DecisionAborted()))
    if (signal.aborted) {
      abort()
    } else {
      signal.addEventListener("abort", abort, { once: true })
    }
    return Effect.sync(() => signal.removeEventListener("abort", abort))
  })

// Rule 41: the provider's signal aborts at the caller's signal, the handle's deadline, and the owning flow's abort, which
// interrupts the bridge's run. None of them waits for a provider that ignores its signal. Fix round 2, F6: the provider's
// signal is the call's own, joined to the caller's before the provider is entered, and the call's end detaches it. The
// abort of any flow of the chain a relayed handle carries ends the call as its own flow's abort does.
const dispatch = <Q extends DecisionQuestions>(
  instance: DecisionProviderInterface,
  request: DecisionRequest<Q>,
  signal: AbortSignal | undefined,
  state: DecisionState,
) => {
  const call = Effect.scoped(
    Effect.flatMap(joinedSignal(signal), (joined) =>
      Effect.tryPromise({
        try: async () => instance.decide({ ...request, signal: joined }),
        catch: (cause) => new Thrown({ cause }),
      }),
    ),
  )
  return withinCall(state, call)
}

// Rules C29 and C42: a wait for user code inside a handle's call ends at the handle's deadline and at the abort of a
// flow of its chain. M4-4 fix round 3, F2: scheduleEffect bounds its schema's wait the same way.
export const withinCall = <A, E, R>(
  state: Pick<StateContext, "authority" | "chain" | "call" | "callback" | "promptCallback">,
  effect: Effect.Effect<A, E, R>,
) =>
  untilChainAbort(
    state.authority?.chain ?? state.chain ?? [],
    spanned(state.authority?.deadline ?? (state.call ?? state.callback ?? state.promptCallback)?.deadlineNanos, effect),
    () => undefined,
  )

// Defect 16 and the brief's receipt table: a result or an error that holds a secret of either side is refused whole. Fix
// round 3, F4 and F8: a result is first copied as plain JSON data, or refused with fixed text, and the copy is screened,
// with only the echo its position allows exempt from the exact match, then decoded against the request's schema. The
// caller gets that copy, so the values are the provider's and only object identity differs.
const receipt = <Q extends DecisionQuestions>(
  settled: Result.Result<unknown, Thrown>,
  values: ReadonlySet<string>,
  expected: ReturnType<typeof expectedOf>,
): Result.Result<DecisionResult<Q>, DecisionSecret | DecisionFailed> => {
  const classified = classifiedText(values)
  if (Result.isFailure(settled)) {
    const text = describeCause(settled.failure.cause)
    return Result.fail(classified(text) ? new DecisionSecret() : new DecisionFailed({ message: text }))
  }
  const plain = plainJson(settled.success)
  if (plain === undefined) {
    return Result.fail(
      new DecisionFailed({ message: "The decision provider returned a value that is not plain JSON data" }),
    )
  }
  if (screen(plain, classified, expected)) {
    return Result.fail(new DecisionSecret())
  }
  return answersRequest<Q>(plain, expected)
    ? Result.succeed(plain)
    : Result.fail(
        new DecisionFailed({ message: "The decision provider returned a result that does not answer the request" }),
      )
}

const decision = <Q extends DecisionQuestions>(state: DecisionState, origin: WriteOrigin, options: DecideOptions<Q>) =>
  Effect.gen(function* () {
    const secrets = yield* learned(state, origin)
    const config = yield* resolveSlots(options.provider, secrets, origin)
    const values = yield* screenSet(state, origin)
    const request = yield* screenRequest(options, values)
    // F8: what the receipt is held to is fixed before the provider can change its request.
    const expected = expectedOf(request.questions)
    const resolved = { ...config, apiKey: typeof config.apiKey === "string" ? config.apiKey : "" }
    const instance = yield* build(options.provider, { ...resolved, fetch: yield* FetchHttpClient.Fetch }, values)
    const settled = yield* dispatch(instance, request, options.signal, state).pipe(
      Effect.map((result): Result.Result<unknown, Thrown> => Result.succeed(result)),
      Effect.catchTag("Thrown", (thrown) => Effect.succeed(Result.fail(thrown))),
    )
    // What the crossing classified while the provider ran screens the receipt too.
    return yield* Effect.fromResult(receipt<Q>(settled, yield* screenSet(state, origin), expected))
  })

// Fix round 2, F7: everything a call needs from its options, taken before any await. The context and the questions are
// copied as plain data, so a caller that reuses or edits its options object cannot change a call already made.
const taken = <Q extends DecisionQuestions>(options: DecideOptions<Q>): DecideOptions<Q> | string => {
  if (!Predicate.isObject(options)) {
    return "decide takes an options object"
  }
  const { provider, model, context, questions, signal } = options
  if (typeof provider !== "function") {
    return "decide takes a provider factory"
  }
  if (!Predicate.isObject(questions)) {
    return "decide takes a questions object"
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    return "decide takes an AbortSignal as its signal"
  }
  const copied = mapStrings({ context, questions }, (text) => text)
  return { provider, model, ...copied, ...(signal && { signal }) }
}

// Fix round 3, F6: the caller's abort also ends the wait for the handle's final liveness read, which runs after the
// call's own race. That path returns nothing of the provider's, and the read's outcome is dropped. A relayed handle wraps
// its whole public call in it, its error screen included. A signal that already fired never fires its event again, so
// it rejects at once.
export const untilAborted = <A>(pending: Promise<A>, signal: AbortSignal | undefined) => {
  if (signal === undefined) {
    return pending
  }
  if (signal.aborted) {
    pending.catch(() => undefined)
    return Promise.reject(new DecisionAborted())
  }
  // oxlint-disable-next-line promise/avoid-new -- Bridges an AbortSignal listener to race against the pending promise and remove the listener on settle.
  return new Promise<A>((resolve, reject) => {
    const abort = () => reject(new DecisionAborted())
    signal.addEventListener("abort", abort, { once: true })
    const settle = () => signal.removeEventListener("abort", abort)
    pending.then(resolve, reject)
    pending.then(settle, settle)
  })
}

// Fix round 2: the one entry of every handle kind. F7: a relayed handle calls it before its gate, so its options are
// taken at the call. F6: the caller's signal can end the call until it returns, the receipt's screen included, and is
// read again at the return. F3: the call's outcome, a refusal or a provider's diagnostic as much as a result, is data
// until the handle's liveness read and expiry check pass, so a handle whose flow ended returns nothing of the provider's.
export const decideOn =
  (state: DecisionState, caller: Caller) =>
  async <const Q extends DecisionQuestions>(options: DecideOptions<Q>): Promise<DecisionResult<Q>> => {
    const call = taken(options)
    if (typeof call === "string") {
      return invalid(call)
    }
    const { signal } = call
    const work = decision(state, caller.origin, call)
    const read = caller.read(Effect.result(signal ? Effect.raceFirst(callerAbort(signal), work) : work))
    const outcome = await untilAborted(read, signal)
    caller.check()
    if (signal?.aborted) {
      throw new DecisionAborted()
    }
    if (Result.isFailure(outcome)) {
      throw outcome.failure
    }
    return outcome.success
  }
