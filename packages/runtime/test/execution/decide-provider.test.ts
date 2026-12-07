import { describe, expect, it } from "@effect/vitest"
import type { ProviderConfigSlots } from "@standardagents/spec"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { attempt } from "#conformance/scenarios/harness.ts"
import { answer, decisionLayer, optionsFor, resting } from "#runtime/test/execution/decide-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const slots = {
  apiKey: { type: "secret", defaultEnv: "FIXTURE_DECISION_KEY", required: true, overridable: true },
  baseUrl: { type: "url", defaultEnv: "FIXTURE_DECISION_URL", required: true, overridable: true },
} satisfies ProviderConfigSlots

function threadCredentials() {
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
    }).toEqual({
      calls: ["done", "done", "done"],
      routes: [
        ["first", endpoints[0], "fixture-first-credential"],
        ["second", endpoints[1], "fixture-second-credential"],
        ["first again", endpoints[0], "fixture-rotated-credential"],
      ],
    })
  }).pipe(Effect.provide(decisionLayer))
}

function liveSlots() {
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
    }).toEqual({
      calls: ["done", "done"],
      credentials: [
        ["fixture-live-one", "[redacted]"],
        ["fixture-live-two", "[redacted]"],
      ],
    })
    for (const { config } of provider.requests) {
      expect(config.baseUrl).toBe(env.FIXTURE_DECISION_URL)
      const fetch = config.fetch
      expect.assert(fetch)
      expect(yield* Effect.promise(async () => (await fetch("data:,unmodified")).text())).toBe("fixture transport")
    }
  }).pipe(
    Effect.provide(makeLayer({ provider: chat }, { instanceEnv: env })),
    Effect.provideService(FetchHttpClient.Fetch, transport),
  )
}

function mixedScopes() {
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
    }).toEqual({
      calls: ["SetupError", "SetupError", "done", "SetupError"],
      configs: [
        ["https://thread.invalid", "https://thread-upload.invalid", "fixture-local-credential", "fixture-local-signer"],
      ],
    })
  }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }, { instanceEnv })))
}

describe("decision provider", () => {
  it.effect(
    "dispatches through one factory with the current credential and destination of each thread",
    threadCredentials,
  )

  it.effect("reads instance slots live even for a name captured at startup and passes the host transport", liveSlots)

  it.effect("dispatches only after every destination and credential slot comes from the same scope", mixedScopes)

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
      expect({ calls, decision: decision.requests, chat: chat.requests }).toEqual({
        calls: ["SetupError", "SetupError", "SetupError"],
        decision: [],
        chat: [],
      })
    }).pipe(Effect.provide(decisionLayer)),
  )
})
