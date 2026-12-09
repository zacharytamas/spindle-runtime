import { describe, expect, it } from "@effect/vitest"
import type { ProviderConfigSlots, ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { attempt, gate } from "#conformance/scenarios/harness.ts"
import { ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { commandEnvironment } from "#runtime/execution/config-snapshot.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { processVariable } from "#runtime/scripts/process-env.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { answer, decisionLayer, optionsFor, requestFor, resting } from "#runtime/test/execution/decide-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { createChild, relationships, seedChild, settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const slots = {
  apiKey: { type: "secret", defaultEnv: "FIXTURE_DECISION_KEY", required: true, overridable: true },
  baseUrl: { type: "url", defaultEnv: "FIXTURE_DECISION_URL", required: true, overridable: true },
} satisfies ProviderConfigSlots

const threadCredentials = () => {
  const provider = new ScriptedDecisionProvider([answer(), answer(), answer()])
  provider.factory.configSlots = slots
  return Effect.gen(function* () {
    const first = yield* resting
    const second = yield* resting
    const endpoints = ["https://one.invalid", "https://two.invalid"] as const
    const calls = yield* Effect.promise(async () => {
      const options = optionsFor(provider.factory)
      await first.setEnv("FIXTURE_DECISION_URL", endpoints[0], { type: "text" })
      await second.setEnv("FIXTURE_DECISION_URL", endpoints[1], { type: "text" })
      await first.setEnv("FIXTURE_DECISION_KEY", "fixture-first-credential", { type: "secret" })
      await second.setEnv("FIXTURE_DECISION_KEY", "fixture-second-credential", { type: "secret" })
      const a = await attempt(() => first.decide({ ...options, context: "first" }))
      const b = await attempt(() => second.decide({ ...options, context: "second" }))
      await first.setEnv("FIXTURE_DECISION_KEY", "fixture-rotated-credential", { type: "secret" })
      const c = await attempt(() => first.decide({ ...options, context: "first again" }))
      return [a, b, c]
    })
    expect({
      calls,
      routes: provider.requests.map(({ request, config }) => [request.context, config.baseUrl, config.apiKey]),
    }).toStrictEqual({
      calls: ["done", "done", "done"],
      routes: [
        ["first", endpoints[0], "fixture-first-credential"],
        ["second", endpoints[1], "fixture-second-credential"],
        ["first again", endpoints[0], "fixture-rotated-credential"],
      ],
    })
  }).pipe(Effect.provide(decisionLayer))
}

const liveSlots = () => {
  const env = { FIXTURE_DECISION_KEY: "fixture-startup-value", FIXTURE_DECISION_URL: "https://instance.invalid" }
  const chat = new ScriptedProvider([])
  chat.factory.configSlots = slots
  const provider = new ScriptedDecisionProvider([answer(), answer()])
  provider.factory.configSlots = slots
  const transport = Object.assign(async () => new Response("fixture transport"), { preconnect: () => {} })
  return Effect.gen(function* () {
    const state = yield* resting
    const readSnapshot = state.instanceEnv
    expect.assert(readSnapshot)
    expect(yield* Effect.promise(() => readSnapshot("FIXTURE_DECISION_KEY"))).toBe("fixture-startup-value")
    const calls = []
    for (const credential of ["fixture-live-one", "fixture-live-two"]) {
      env.FIXTURE_DECISION_KEY = credential
      calls.push(
        yield* Effect.promise(() =>
          attempt(() => state.decide({ ...optionsFor(provider.factory), context: credential })),
        ),
      )
    }
    expect({
      calls,
      credentials: provider.requests.map(({ config, request }) => [config.apiKey, request.context]),
    }).toStrictEqual({
      calls: ["done", "done"],
      credentials: [
        ["fixture-live-one", "[redacted]"],
        ["fixture-live-two", "[redacted]"],
      ],
    })
    for (const { config } of provider.requests) {
      expect(config.baseUrl).toBe(env.FIXTURE_DECISION_URL)
      const { fetch } = config
      expect.assert(fetch)
      expect(yield* Effect.promise(async () => (await fetch("data:,unmodified")).text())).toBe("fixture transport")
    }
  }).pipe(
    Effect.provide(makeLayer({ provider: chat }, { instanceEnv: env })),
    Effect.provideService(FetchHttpClient.Fetch, transport),
  )
}

const mixedScopes = () => {
  const provider = new ScriptedDecisionProvider([answer(), answer(), answer()])
  provider.factory.configSlots = {
    ...slots,
    uploadUrl: { type: "url", defaultEnv: "FIXTURE_UPLOAD_URL", required: true, overridable: true },
    signingKey: { type: "secret", defaultEnv: "FIXTURE_SIGNER", required: true, overridable: true },
  }
  const instanceEnv = {
    FIXTURE_DECISION_KEY: "fixture-shared-credential",
    FIXTURE_SIGNER: "fixture-shared-signer",
    FIXTURE_UPLOAD_URL: "https://instance-upload.invalid",
    FIXTURE_DECISION_URL: "https://instance.invalid",
  }
  return Effect.gen(function* () {
    const state = yield* resting
    const decide = () => attempt(() => state.decide(optionsFor(provider.factory)))
    const calls = yield* Effect.promise(async () => {
      await state.setEnv("FIXTURE_DECISION_URL", "https://thread.invalid", { type: "text" })
      await state.setEnv("FIXTURE_UPLOAD_URL", "https://thread-upload.invalid", { type: "text" })
      const inherited = await decide()
      await state.setEnv("FIXTURE_DECISION_KEY", "fixture-local-credential", { type: "secret" })
      const stillMixed = await decide()
      await state.setEnv("FIXTURE_SIGNER", "fixture-local-signer", { type: "secret" })
      return [inherited, stillMixed, await decide()]
    })
    const other = yield* resting
    yield* Effect.promise(async () => {
      await other.setEnv("FIXTURE_DECISION_URL", "https://thread.invalid", { type: "text" })
      await other.setEnv("FIXTURE_DECISION_KEY", "fixture-local-credential", { type: "secret" })
      await other.setEnv("FIXTURE_SIGNER", "fixture-local-signer", { type: "secret" })
      calls.push(await attempt(() => other.decide(optionsFor(provider.factory))))
    })
    expect({
      calls,
      configs: provider.requests.map(({ config }) => [
        config.baseUrl,
        config.uploadUrl,
        config.apiKey,
        config.signingKey,
      ]),
    }).toStrictEqual({
      calls: ["SetupError", "SetupError", "done", "SetupError"],
      configs: [
        ["https://thread.invalid", "https://thread-upload.invalid", "fixture-local-credential", "fixture-local-signer"],
      ],
    })
  }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }, { instanceEnv })))
}

// Fix round 1, F2: the configuration provider the CLI installs reads the process at the call, so a decision slot gets a
// value that changed after startup.
const processRotation = () => {
  const name = "SPINDLE_FIXTURE_DECISION_TIMEOUT"
  const provider = new ScriptedDecisionProvider([answer(), answer()])
  provider.factory.configSlots = { timeout: { type: "number", defaultEnv: name, required: true } }
  const variable = processVariable(name)
  return Effect.gen(function* () {
    const state = yield* resting
    for (const value of ["101", "202"]) {
      variable.set(value)
      yield* Effect.promise(() => state.decide(optionsFor(provider.factory)))
    }
    expect(provider.requests.map(({ config }) => config.timeout)).toStrictEqual([101, 202])
  }).pipe(
    Effect.ensuring(Effect.sync(variable.restore)),
    Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }, { configProvider: commandEnvironment })),
  )
}

// Fix round 1, F7: a caller that repoints a reused options object while a call waits leaves that call with the factory
// it was given, configured by that factory's own slots.
const reusedOptions = () => {
  const first = new ScriptedDecisionProvider([answer()])
  first.factory.configSlots = { timeout: { type: "number", defaultEnv: "FIXTURE_DECISION_WAIT", default: 100 } }
  const second = new ScriptedDecisionProvider([answer()])
  second.factory.configSlots = { timeout: { type: "number", default: 200 } }
  const reading = gate()
  const resume = gate()
  return Effect.gen(function* () {
    const state = yield* resting
    const store = yield* ThreadStore
    const read = store.getEnv.bind(store)
    const spy = vi.spyOn(store, "getEnv").mockImplementation((threadId, name, origin) =>
      name === "FIXTURE_DECISION_WAIT"
        ? Effect.andThen(
            Effect.promise(() => {
              reading.release()
              return resume.opened
            }),
            read(threadId, name, origin),
          )
        : read(threadId, name, origin),
    )
    const options = optionsFor(first.factory)
    try {
      const call = state.decide(options)
      yield* Effect.promise(() => reading.opened)
      options.provider = second.factory
      resume.release()
      yield* Effect.promise(() => call)
    } finally {
      resume.release()
      spy.mockRestore()
    }
    expect({ first: first.requests.map(({ config }) => config.timeout), second: second.requests.length }).toStrictEqual(
      {
        first: [100],
        second: 0,
      },
    )
  }).pipe(Effect.provide(decisionLayer))
}

// Fix round 2, F7: every handle takes what a call needs from its options at the call. A relayed handle's call made
// before its gate does not see the factory, the model or the questions its caller sets on the reused options next, and
// neither does a local one see an edit inside the questions.
const editedOptions = () => {
  const first = new ScriptedDecisionProvider([answer(), answer()])
  const second = new ScriptedDecisionProvider([answer(), answer()])
  return Effect.gen(function* () {
    const { root, live } = yield* family
    const sent = []
    for (const handle of [live, root]) {
      const options = optionsFor(first.factory)
      const call = handle.decide(options)
      options.provider = second.factory
      options.model = "edited-model"
      options.questions.route.options = { edited: null }
      sent.push(yield* Effect.promise(() => attempt(() => call)))
    }
    expect({
      sent,
      requests: first.requests.map(({ request }) => [request.model, request.questions.route]),
      second: second.requests.length,
    }).toStrictEqual({
      sent: ["done", "done"],
      requests: Array.from({ length: 2 }, () => ["fixture-model", requestFor().questions.route]),
      second: 0,
    })
  }).pipe(Effect.provide(treeSetup().layer))
}

// Fix round 1, F1: a value an ancestor supplied reaches a child as inherited configuration, by a propagated setEnv or by
// a scopedEnv transfer, so a destination the child chose never receives it.
const scoped = {
  agent: "researcher",
  as: "keyed",
  scopedEnv: ["FIXTURE_DECISION_KEY"],
  initUserMessageProperty: "topic",
}
const ancestorProvider = () => {
  const provider = new ScriptedDecisionProvider(Array.from({ length: 4 }, answer))
  provider.factory.configSlots = slots
  const decide = (state: ThreadState) => attempt(() => state.decide(optionsFor(provider.factory)))
  return { provider, decide }
}

const propagatedCopies = (root: ThreadState, own: ThreadState, decide: (state: ThreadState) => Promise<string>) =>
  Effect.promise(async () => {
    await root.setEnv("FIXTURE_DECISION_URL", "https://parent.invalid", { type: "text" })
    await root.setEnv("FIXTURE_DECISION_KEY", "fixture-parent-credential", { type: "secret" })
    const allInherited = await decide(own)
    await own.setEnv("FIXTURE_DECISION_URL", "https://child.invalid", { type: "text" })
    const childDestination = await decide(own)
    await own.setEnv("FIXTURE_DECISION_KEY", "fixture-child-credential", { type: "secret" })
    const reassigned = await decide(own)
    await root.setEnv("FIXTURE_DECISION_URL", "https://parent-again.invalid", { type: "text" })
    return { allInherited, childDestination, reassigned, inheritedDestination: await decide(own) }
  })

const ancestorCopies = () => {
  const { provider, decide } = ancestorProvider()
  return Effect.gen(function* () {
    const { root, own } = yield* family
    const propagated = yield* propagatedCopies(root, own, decide)
    const ref = yield* createChild(root.threadId, "keyed", "k1")
    yield* settled(ref)
    const child = yield* stateAtRest(ref)
    const transferred = yield* Effect.promise(async () => {
      await child.setEnv("FIXTURE_DECISION_URL", "https://child.invalid", { type: "text" })
      return decide(child)
    })
    expect({
      propagated,
      transferred,
      routes: provider.requests.map(({ config }) => [config.baseUrl, config.apiKey]),
    }).toStrictEqual({
      propagated: {
        allInherited: "done",
        childDestination: "SetupError",
        reassigned: "done",
        inheritedDestination: "SetupError",
      },
      transferred: "SetupError",
      routes: [
        ["https://parent.invalid", "fixture-parent-credential"],
        ["https://child.invalid", "fixture-child-credential"],
      ],
    })
  }).pipe(Effect.provide(treeSetup({}, { side: { subagents: [...relationships, scoped] } }).layer))
}

// Fix round 2, F1: each slot's scope is the origin of its value, the thread that chose it or the instance, so descending a
// level changes neither who chose a destination nor who supplied its credential.
const URL_NAME = "FIXTURE_DECISION_URL"
const KEY_NAME = "FIXTURE_DECISION_KEY"
const originEnv = { [KEY_NAME]: "fixture-instance-credential", [URL_NAME]: "https://instance.invalid" }
const text = { type: "text" } as const

const ancestorPairs = (decide: (state: ThreadState) => Promise<string>) =>
  Effect.gen(function* () {
    const { root, own, ref } = yield* family
    const grandchild = yield* stateAtRest((yield* seedChild(ref)).id)
    return yield* Effect.promise(async () => {
      await root.setEnv(URL_NAME, "https://parent.invalid", text)
      const parentAtParent = await decide(root)
      const parentAtChild = await decide(own)
      await own.setEnv(KEY_NAME, "fixture-child-credential", { type: "secret" })
      const twoAncestors = await decide(grandchild)
      await own.setEnv(URL_NAME, "https://child.invalid", text)
      return { parentAtParent, parentAtChild, twoAncestors, oneAncestor: await decide(grandchild) }
    })
  })

const transferPairs = (decide: (state: ThreadState) => Promise<string>) =>
  Effect.gen(function* () {
    const { root } = yield* family
    const ref = yield* createChild(root.threadId, "keyed", "k1")
    yield* settled(ref)
    const child = yield* stateAtRest(ref)
    const fromInstance = yield* Effect.promise(() => decide(child))
    yield* Effect.promise(() => root.setEnv(URL_NAME, "https://parent.invalid", text))
    return { fromInstance, parentDestination: yield* Effect.promise(() => decide(child)) }
  })

// A credential whose origin cannot be told, as a legacy row's or one an older process wrote, pairs with no destination.
const unknownOrigin = () => {
  const provider = new ScriptedDecisionProvider([answer(), answer()])
  provider.factory.configSlots = slots
  return Effect.gen(function* () {
    const state = yield* resting
    const decide = () => attempt(() => state.decide(optionsFor(provider.factory)))
    yield* Effect.promise(() => state.setEnv(URL_NAME, "https://thread.invalid", text))
    yield* Effect.promise(() => state.setEnv(KEY_NAME, "fixture-thread-credential", { type: "secret" }))
    const known = yield* Effect.promise(decide)
    const sql = yield* SqlClient
    yield* sql`UPDATE thread_env SET origin = NULL WHERE thread_id = ${state.threadId} AND name = ${KEY_NAME}`
    expect({ known, unknown: yield* Effect.promise(decide), sent: provider.requests.length }).toStrictEqual({
      known: "done",
      unknown: "SetupError",
      sent: 1,
    })
  }).pipe(Effect.provide(decisionLayer))
}

const originPairs = () => {
  const provider = new ScriptedDecisionProvider(Array.from({ length: 6 }, answer))
  provider.factory.configSlots = slots
  const decide = (state: ThreadState) => attempt(() => state.decide(optionsFor(provider.factory)))
  const { setup } = treeSetup({}, { side: { subagents: [...relationships, scoped] } })
  return Effect.gen(function* () {
    const ancestors = yield* ancestorPairs(decide)
    const transfers = yield* transferPairs(decide)
    expect({
      ancestors,
      transfers,
      routes: provider.requests.map(({ config }) => [config.baseUrl, config.apiKey]),
    }).toStrictEqual({
      ancestors: {
        parentAtParent: "SetupError",
        parentAtChild: "SetupError",
        twoAncestors: "SetupError",
        oneAncestor: "done",
      },
      transfers: { fromInstance: "done", parentDestination: "SetupError" },
      routes: [
        ["https://child.invalid", "fixture-child-credential"],
        ["https://instance.invalid", "fixture-instance-credential"],
      ],
    })
  }).pipe(Effect.provide(makeLayer(setup, { instanceEnv: originEnv })))
}

describe("decision provider", () => {
  it.effect(
    "dispatches through one factory with the current credential and destination of each thread",
    threadCredentials,
  )

  it.effect("reads instance slots live even for a name captured at startup and passes the host transport", liveSlots)

  it.effect(
    "reads a process value that changed after startup through the CLI's configuration provider",
    processRotation,
  )

  it.effect("dispatches only after every destination and credential slot comes from the same scope", mixedScopes)

  it.effect(
    "counts a credential that an ancestor propagated or transferred as inherited, so a child destination never gets it",
    ancestorCopies,
  )

  it.effect(
    "pairs a destination only with credentials whose value the same thread or the instance chose, at every depth",
    originPairs,
  )

  it.effect("refuses a credential whose origin cannot be told with any destination", unknownOrigin)

  it.effect("keeps the factory a call was given when the caller repoints a reused options object", reusedOptions)

  it.effect(
    "takes a call's factory, model and questions at the call on a relayed handle and a local one",
    editedOptions,
  )

  it.effect("requires both the decision kind and a callable decide on the instance", () =>
    Effect.gen(function* () {
      const state = yield* resting
      const chat = new ScriptedProvider([])
      const decision = new ScriptedDecisionProvider([answer()])
      const noKind = () => Object.assign(chat, { decide: decision.factory({ apiKey: "" }).decide })
      const noMethod = () => ({ name: "incomplete", specificationVersion: "1", kind: "decision" })
      const calls = []
      for (const factory of [chat.factory, noKind, noMethod]) {
        // These factories come from JavaScript, beyond the spec's static check.
        calls.push(
          yield* Effect.promise(() =>
            attempt(() => Reflect.apply(state.decide, state, [{ ...optionsFor(decision.factory), provider: factory }])),
          ),
        )
      }
      expect({ calls, decision: decision.requests, chat: chat.requests }).toStrictEqual({
        calls: ["SetupError", "SetupError", "SetupError"],
        decision: [],
        chat: [],
      })
    }).pipe(Effect.provide(decisionLayer)),
  )
})
