import { describe, expect, it } from "@effect/vitest"
import { defineModel } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { promptAgent } from "#conformance/scenarios/direct-execution/fixtures.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const fixture = () => {
  const owner = new ScriptedProvider([{ text: "owner reply" }])
  const target = new ScriptedProvider([{ text: "helper reply" }])
  const helper = promptAgent("helper", target)
  const broken = { provider: owner, agents: [helper.agent], models: [helper.model] }
  const repaired = { ...broken, prompts: [helper.prompt] }
  return { owner, target, broken, repaired }
}

// F1: the target's prompt loads, but its provider needs a key that has no value until the test restores it.
const providerFixture = () => {
  const owner = new ScriptedProvider([{ text: "owner reply" }])
  const target = new ScriptedProvider([{ text: "helper reply" }])
  const helper = promptAgent("helper", target)
  const apiKey: { type: "secret"; required: true; defaultEnv: string; default?: string } = {
    type: "secret",
    required: true,
    defaultEnv: "HELPER_API_KEY",
  }
  const provider = Object.assign(target.factory, { configSlots: { apiKey } })
  const model = defineModel({ name: "helper_model", model: "scripted-helper", provider })
  const setup = { provider: owner, agents: [helper.agent], models: [model], prompts: [helper.prompt] }
  return { owner, target, apiKey, setup }
}

const failedSwitch = Effect.gen(function* failedSwitch() {
  const { id } = yield* createThread("assistant")
  const state = yield* stateAtRest(id)
  yield* Effect.promise(() => state.runAgent("helper"))
  const supervisor = yield* ThreadSupervisor
  yield* supervisor.settled(id)
  expect(yield* supervisor.status(id)).toMatchObject({ state: "failed", reason: "fatal_error" })
  return id
})

describe("Queued agent setup", () => {
  it.effect("D2: a setup failure leaves the agent queued without starting another run", () => {
    const { broken, owner, target } = fixture()
    return Effect.gen(function* () {
      const sql = yield* SqlClient
      // A second failed run could leave the same final status without ever contacting a provider.
      yield* sql`CREATE TEMP TABLE starts (flow_id TEXT)`
      yield* sql`CREATE TEMP TRIGGER record_start AFTER UPDATE OF flow_id ON threads
        WHEN NEW.flow_id IS NOT NULL AND OLD.flow_id IS NOT NEW.flow_id
        BEGIN INSERT INTO starts VALUES (NEW.flow_id); END`
      const id = yield* failedSwitch
      yield* TestClock.adjust("1 second")
      expect(yield* sql`SELECT flow_id FROM starts`).toHaveLength(1)
      expect(owner.requests).toHaveLength(0)
      expect(target.requests).toHaveLength(0)
      expect(
        yield* sql`SELECT kind, json_extract(payload, '$.agentName') AS agent, disposition
        FROM queue WHERE thread_id = ${id}`
      ).toEqual([{ kind: "agent", agent: "helper", disposition: "pending" }])
    }).pipe(Effect.provide(makeLayer(broken)))
  })

  it.effect("D2: the next admission runs the queued agent after its prompt is restored", () =>
    withDatabaseFile((filename) => {
      const { broken, repaired, target, owner } = fixture()
      return Effect.gen(function* () {
        const id = yield* failedSwitch.pipe(Effect.provide(makeLayer(broken, { filename })))
        yield* Effect.gen(function* () {
          const { outcome } = yield* sendMessage(id, "next admission")
          expect(outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(target.requests).toHaveLength(1)
          expect(owner.requests).toHaveLength(0)
          expect(target.requests[0]?.messages).toContainEqual({ role: "user", content: "next admission" })
          expect((yield* storedMessages(id)).messages.map((m) => m.content)).toStrictEqual([
            "next admission",
            "helper reply",
          ])
          const sql = yield* SqlClient
          expect(yield* sql`SELECT seq FROM queue WHERE thread_id = ${id}`).toStrictEqual([])
        }).pipe(Effect.provide(makeLayer(repaired, { filename })))
      })
    })
  )

  it.effect("F1: a provider setup failure leaves the agent queued for the next admission", () => {
    const { owner, target, apiKey, setup } = providerFixture()
    return Effect.gen(function* () {
      const id = yield* failedSwitch
      const sql = yield* SqlClient
      expect(yield* sql`SELECT kind, disposition FROM queue WHERE thread_id = ${id}`).toEqual([
        { kind: "agent", disposition: "pending" },
      ])
      apiKey.default = "restored"
      const { outcome } = yield* sendMessage(id, "next admission")
      expect(outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
      expect(target.requests).toHaveLength(1)
      expect(owner.requests).toHaveLength(0)
    }).pipe(Effect.provide(makeLayer(setup)))
  })
})
