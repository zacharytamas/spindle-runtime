import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHook, defineTool } from "@standardagents/spec"
import { Duration, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { gate, ok, project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { answerInteractive } from "#runtime/invocation/answer.ts"
import { startInteractive } from "#runtime/invocation/interactive.ts"
import { openSessionStore } from "#runtime/invocation/session-store.ts"
import { calls, fnTool } from "#runtime/test/execution/upward-fixtures.ts"
import { hostFor, input, interactiveSetup, sessionFile } from "#runtime/test/invocation/interactive-fixture.ts"
import { raw } from "#runtime/test/store/sealed-fixtures.ts"

type Host = Effect.Success<ReturnType<typeof hostFor>>

const both = [
  { id: "target", prompt: "Which Node version does CI run?" },
  { id: "compat", prompt: "Which older versions must still work?" },
]
const target = { id: "target", answer: "24" }
const compat = { id: "compat", answer: "Keep Node 22" }
const delivered = JSON.stringify({ answers: [target, compat] })

const begin = Effect.fnUntraced(function* (host: Host) {
  const result = yield* startInteractive(host, input)
  expect.assert(result.ok && result.response.status === "needs_input")
  return result.response.continuation
})

const stored = Effect.fnUntraced(function* (host: Host) {
  const file = yield* sessionFile(host)
  expect.assert(file)
  return yield* raw(file, (sql) =>
    Effect.all(
      {
        roots: sql<{
          id: string
          session_id: string | null
        }>`SELECT id, session_id FROM threads WHERE parent_id IS NULL`,
        rounds: sql<{ session: string; state: string; response: string | null }>`
          SELECT session, state, response FROM invocation_rounds ORDER BY rowid`,
        answers: sql<{ content: string }>`SELECT content FROM messages WHERE role = 'user' ORDER BY seq`,
      },
      { concurrency: 1 },
    ),
  )
})

const recordLoads = (host: Host, onLoad: Effect.Effect<void> = Effect.void) => {
  let count = 0
  const registry = host.registry.pipe(
    Layer.tap(() => {
      count += 1
      return onLoad
    }),
  )
  return { loads: () => count, host: { ...host, registry } }
}

const merged = (setup: Setup, extra: Partial<Setup>) => ({
  ...setup,
  ...extra,
  tools: { ...setup.tools, ...extra.tools },
})

describe("answer an interactive invocation", () => {
  it.effect("delivers each batch to the original root and asks again with a fresh token", () => {
    let creations = 0
    const remember = fnTool((state) => state.setValue("package", "web-api"))
    const recall = defineTool({
      description: "Read the remembered package",
      execute: async (state) => ok(`package=${await state.getValue("package")}`),
    })
    const again = [{ id: "target", prompt: "Confirm the CI version" }]
    const result = { target: "24", compatibility: "Keep Node 22" }
    const { setup, provider } = interactiveSetup([
      calls("remember"),
      calls("ask_caller", { progress: "Reviewing web-api", questions: both }),
      calls("recall"),
      calls("ask_caller", { questions: again }),
      calls("finish", { result }),
    ])
    const definitions = project(
      merged(setup, {
        tools: { remember, recall },
        prompt: { includeChat: true, includePastTools: true },
        agent: { hooks: ["count"] },
        hooks: [
          defineHook({
            id: "count",
            hook: "after_thread_created",
            execute: async () => {
              creations += 1
            },
          }),
        ],
      }),
    )
    return Effect.gen(function* () {
      const host = yield* hostFor(definitions)
      const first = yield* begin(host)
      const batch = { continuation: first, answers: [compat, target] }
      const pending = answerInteractive(host, batch)
      batch.answers.length = 0
      const reordered = yield* pending
      expect(reordered).toStrictEqual({
        ok: true,
        response: { status: "needs_input", continuation: expect.any(String), questions: again },
      })
      expect.assert(reordered.ok && reordered.response.status === "needs_input")
      const second = reordered.response.continuation
      expect(second).not.toBe(first)
      const conflicting = { ...target, answer: "26" }
      expect(yield* answerInteractive(host, { continuation: first, answers: [conflicting, compat] })).toMatchObject({
        ok: false,
        code: "invalid_input",
      })
      const confirm = { id: "target", answer: "  24 \n" }
      expect(yield* answerInteractive(host, { continuation: second, answers: [confirm] })).toStrictEqual({
        ok: true,
        response: { status: "completed", result },
      })

      const last = (index: number) => provider.requests[index]?.messages.at(-1)
      expect({
        requests: provider.requests.length,
        creations,
        answered: last(2),
        history: provider.requests[2]?.messages.map(({ content }) => content),
        recalled: last(3),
        confirmed: last(4),
      }).toMatchObject({
        requests: 5,
        creations: 1,
        answered: { role: "user", content: delivered },
        history: expect.arrayContaining([input.message, expect.stringContaining("Reviewing web-api")]),
        recalled: { role: "tool", content: "package=web-api" },
        confirmed: { role: "user", content: JSON.stringify({ answers: [confirm] }) },
      })

      const { roots, rounds, answers } = yield* stored(host)
      const session = rounds[0]?.session
      expect({ roots, rounds, answers: answers.map(({ content }) => content) }).toEqual({
        roots: [{ id: expect.any(String), session_id: null }],
        rounds: [
          { session, state: "published", response: expect.any(String) },
          { session, state: "published", response: expect.any(String) },
        ],
        answers: [input.message, delivered, JSON.stringify({ answers: [confirm] })],
      })

      expect(yield* answerInteractive(host, { continuation: second, answers: [target] })).toMatchObject({
        ok: false,
        code: "invalid_input",
      })
      expect(provider.requests).toHaveLength(5)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("leaves the round waiting for invalid batches and tokens without loading the project", () => {
    const { setup, provider } = interactiveSetup([
      calls("ask_caller", { questions: both }),
      calls("finish", { result: {} }),
    ])
    return Effect.gen(function* () {
      const plain = yield* hostFor(project(setup))
      const token = yield* begin(plain)
      const { host, loads } = recordLoads(plain)
      const invalid = [
        null,
        { continuation: token },
        { continuation: token, answers: [] },
        { continuation: token, answers: [target] },
        { continuation: token, answers: [target, compat, { id: "extra", answer: "x" }] },
        { continuation: token, answers: [target, target] },
        { continuation: token, answers: [target, { id: "compat", answer: " " }] },
        { continuation: token, answers: [target, { ...compat, note: "x" }] },
        { continuation: token, answers: [target, compat], extra: true },
        { continuation: `${token}x`, answers: [target, compat] },
        { continuation: " ", answers: [target, compat] },
      ]
      for (const [index, request] of invalid.entries()) {
        expect(yield* answerInteractive(host, request), `invalid batch ${index}`).toMatchObject({
          ok: false,
          code: "invalid_input",
        })
      }
      expect(loads()).toBe(0)
      expect(provider.requests).toHaveLength(1)
      expect((yield* stored(plain)).rounds.map(({ state }) => state)).toEqual(["waiting"])
      expect(yield* answerInteractive(host, { continuation: token, answers: [target, compat] })).toMatchObject({
        ok: true,
        response: { status: "completed" },
      })
      expect(loads()).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("admits exactly one of several competing batches", () => {
    const { setup, provider } = interactiveSetup([
      calls("ask_caller", { questions: both }),
      calls("finish", { result: { done: true } }),
    ])
    return Effect.gen(function* () {
      const plain = yield* hostFor(project(setup))
      const token = yield* begin(plain)
      const open = gate()
      const batches = [
        [target, compat],
        [compat, target],
        [target, { id: "compat", answer: "Drop Node 22" }],
      ]
      let arrived = 0
      const { host } = recordLoads(
        plain,
        Effect.promise(() => {
          arrived += 1
          if (arrived === batches.length) {
            open.release()
          }
          return open.opened
        }),
      )
      const results = yield* Effect.forEach(
        batches,
        (answers) => answerInteractive(host, { continuation: token, answers }),
        { concurrency: "unbounded" },
      )
      expect(results.filter((result) => result.ok)).toHaveLength(1)
      expect(results.filter((result) => !result.ok)).toEqual([
        expect.objectContaining({ code: "invalid_input" }),
        expect.objectContaining({ code: "invalid_input" }),
      ])
      expect(provider.requests).toHaveLength(2)
      const { answers, rounds } = yield* stored(plain)
      const winner = batches[results.findIndex((result) => result.ok)]
      expect.assert(winner)
      const answer = winner.find(({ id }) => id === "compat")
      expect(answers.map(({ content }) => content)).toEqual([
        input.message,
        JSON.stringify({ answers: [target, answer] }),
      ])
      expect(rounds.map(({ state }) => state)).toEqual(["published"])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("rejects a round that expires before or during admission", () =>
    Effect.gen(function* () {
      for (const during of [false, true]) {
        const { setup, provider } = interactiveSetup([calls("ask_caller", { questions: both })])
        const plain = { ...(yield* hostFor(project(setup))), ttl: Duration.seconds(1) }
        const token = yield* begin(plain)
        const { host, loads } = recordLoads(plain, during ? TestClock.adjust("1 second") : Effect.void)
        if (!during) {
          yield* TestClock.adjust("1 second")
        }
        expect(yield* answerInteractive(host, { continuation: token, answers: [target, compat] })).toStrictEqual({
          ok: false,
          code: "invalid_input",
          message: "The round expired.",
        })
        expect(loads()).toBe(during ? 1 : 0)
        expect(provider.requests).toHaveLength(1)
        const { rounds, answers } = yield* stored(plain)
        expect(rounds.map(({ state }) => state)).toEqual(["waiting"])
        expect(answers).toHaveLength(1)
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rolls back the round's acceptance when the answer cannot be enqueued", () => {
    const { setup, provider } = interactiveSetup([
      calls("ask_caller", { questions: both }),
      calls("finish", { result: { done: true } }),
    ])
    return Effect.gen(function* () {
      const host = yield* hostFor(project(setup))
      const token = yield* begin(host)
      const file = yield* sessionFile(host)
      expect.assert(file)
      const request = { continuation: token, answers: [target, compat] }
      yield* raw(file, (sql) =>
        sql.unsafe(`CREATE TRIGGER no_queue BEFORE INSERT ON queue
          WHEN EXISTS (SELECT 1 FROM invocation_rounds WHERE state = 'accepted')
          BEGIN SELECT RAISE(ABORT, 'blocked'); END`),
      )
      expect(yield* answerInteractive(host, request)).toMatchObject({ ok: false, code: "failed" })
      expect(provider.requests).toHaveLength(1)
      expect((yield* stored(host)).rounds.map(({ state }) => state)).toEqual(["waiting"])
      yield* raw(file, (sql) => sql.unsafe("DROP TRIGGER no_queue"))
      expect(yield* answerInteractive(host, request)).toMatchObject({ ok: true, response: { status: "completed" } })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })

  it.effect("checks the live agent and question binding before sending", () =>
    Effect.gen(function* () {
      for (const change of ["binding", "alias", "during load", "before admission"]) {
        const { setup, provider } = interactiveSetup([calls("ask_caller", { questions: both })])
        const other = defineAgent({ name: "other", sideA: { prompt: "assistant" }, sideB: { human: true } })
        const definitions = project({ ...setup, agents: [other] })
        const plain = yield* hostFor(definitions)
        const token = yield* begin(plain)
        if (change === "binding") {
          Object.assign(definitions.agents[0]?.sideA ?? {}, { stopToolResponseProperty: "other" })
        } else if (change === "alias") {
          const tool = plain.tools.get(plain.alias)
          expect.assert(tool)
          plain.tools.set(plain.alias, { ...tool, agent: "other" })
        } else if (change === "before admission") {
          const file = yield* sessionFile(plain)
          expect.assert(file)
          yield* raw(file, (sql) =>
            sql.unsafe(`CREATE TRIGGER replace_agent AFTER INSERT ON holders
              BEGIN UPDATE threads SET agent_id = 'other'; END`),
          )
        }
        const { host, loads } = recordLoads(
          plain,
          Effect.sync(() => {
            if (change === "during load") {
              plain.tools.delete(plain.alias)
            }
          }),
        )
        expect(
          yield* answerInteractive(host, { continuation: token, answers: [target, compat] }),
          change,
        ).toMatchObject({
          ok: false,
          code: "invalid_config",
        })
        expect(loads(), change).toBe(change === "alias" ? 0 : 1)
        expect(provider.requests).toHaveLength(1)
        expect((yield* stored(plain)).rounds.map(({ state }) => state)).toEqual(["waiting"])
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("reports a failed turn if root deletion starts or sender cleanup fails after delivery", () =>
    Effect.gen(function* () {
      const faults = [
        "AFTER DELETE ON holders BEGIN UPDATE threads SET deleting_at = 1; END",
        "BEFORE DELETE ON waiting_senders BEGIN SELECT RAISE(ABORT, 'cannot release'); END",
      ]
      for (const fault of faults) {
        const { setup, provider } = interactiveSetup([
          calls("ask_caller", { questions: both }),
          calls("finish", { result: { done: true } }),
        ])
        const host = yield* hostFor(project(setup))
        const request = { continuation: yield* begin(host), answers: [target, compat] }
        const file = yield* sessionFile(host)
        expect.assert(file)
        yield* raw(file, (sql) => sql.unsafe(`CREATE TRIGGER fault ${fault}`))
        expect(yield* answerInteractive(host, request), fault).toMatchObject({ ok: false, code: "failed" })
        expect((yield* answerInteractive(host, request)).ok).toBe(false)
        const { rounds, answers } = yield* stored(host)
        expect(rounds).toMatchObject([{ state: "accepted", response: null }])
        expect(answers.map(({ content }) => content)).toEqual([input.message, delivered])
        expect(provider.requests).toHaveLength(2)
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("saves a definitive failure after admission as the round's receipt", () =>
    Effect.gen(function* () {
      for (const name of ["ordinary reply", "binding changed", "registration removed", "binding removed"]) {
        const { setup, provider } = interactiveSetup([
          calls("ask_caller", { questions: both }),
          () => {
            if (name === "ordinary reply") {
              return { text: "plain reply" }
            }
            if (name === "registration removed") {
              host.tools.delete(host.alias)
            } else {
              const property = name === "binding changed" ? "other" : ""
              Object.assign(definitions.agents[0]?.sideA ?? {}, { stopToolResponseProperty: property })
            }
            return calls("ask_caller", { questions: both })
          },
        ])
        const definitions = project(setup)
        const host = yield* hostFor(definitions)
        const original = { ...host, tools: new Map(host.tools) }
        const token = yield* begin(host)
        const code = name === "ordinary reply" ? "no_result" : "failed"
        const request = { continuation: token, answers: [target, compat] }
        const failed = yield* answerInteractive(host, request)
        expect(failed, name).toMatchObject({ ok: false, code })
        const session = yield* openSessionStore(original, token)
        expect(yield* session.rounds.get(session.round), name).toMatchObject({
          state: "published",
          response: JSON.stringify(failed),
        })
        expect((yield* stored(host)).rounds, name).toHaveLength(1)
        expect(yield* answerInteractive(original, request), name).toMatchObject({
          ok: false,
          code: "invalid_input",
        })
        expect(provider.requests, name).toHaveLength(2)
      }
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("keeps an accepted round without a receipt when the turn's outcome is uncertain", () => {
    const entered = gate()
    const wait = defineTool({
      description: "Wait",
      execute: async () => {
        entered.release()
        await new Promise(() => {})
        return ok("never")
      },
    })
    const { setup, provider } = interactiveSetup([calls("ask_caller", { questions: both }), calls("wait")])
    return Effect.gen(function* () {
      const host = yield* hostFor(project(merged(setup, { tools: { wait } })))
      const token = yield* begin(host)
      const answering = yield* Effect.forkScoped(
        answerInteractive(host, { continuation: token, answers: [target, compat] }),
      )
      yield* Effect.promise(() => entered.opened)
      yield* TestClock.adjust("10 seconds")
      expect(yield* Fiber.join(answering)).toMatchObject({ ok: false, code: "timeout" })
      expect(provider.requests).toHaveLength(2)
      const session = yield* openSessionStore(host, token)
      expect(yield* session.rounds.get(session.round)).toMatchObject({ state: "accepted", answers: delivered })
    }).pipe(Effect.scoped, Effect.provide(PlatformLive))
  })
})
