import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { external, INSTANCE_ORIGIN } from "#runtime/store/model.ts"
import type { ThreadEnv } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

// M4-5 fix round 2, F1: the store records the origin of each row's current value, the thread that chose it or the
// instance, and keeps it through propagation and transfer.

const origins = (threadId: string) =>
  ThreadStore.use((store) =>
    Effect.map(store.listEnv(threadId), (rows) => rows.map((row) => [row.name, row.origin] as const)),
  )

const childOf = (parentId: string, transfers: readonly Omit<ThreadEnv, "transfer">[]) =>
  SubagentStore.use((store) =>
    store.create(
      parentId,
      {
        relationship: "child",
        agentId: "child",
        description: "Child",
        side: "a",
        title: null,
        threadName: "child",
        creationArguments: {},
        blocking: 0,
        maxInstances: 2,
        parentCommunication: "implicit",
        firstMessage: { role: "user", content: "start" },
        transfers,
      },
      external,
    ),
  )

const keptOrigins = () =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const { id } = yield* store.createThread({ agentId: "parent" })
    const child = yield* store.createThread({ agentId: "child", parentId: id })
    const walk = { declarers: [], problem: () => undefined }
    const initial = yield* store.setEnv(id, "TOKEN", "fixture-token", "secret", external, walk)
    const propagated = yield* origins(child.id)
    yield* store.setEnv(child.id, "TOKEN", "fixture-token", "secret", external)
    const local = yield* origins(child.id)
    const instance = {
      name: "FROM_INSTANCE",
      value: "fixture-instance",
      type: "secret",
      origin: INSTANCE_ORIGIN,
    } as const
    const { reference } = yield* childOf(id, [{ ...initial, type: "secret" }, instance])
    const grand = yield* childOf(reference, [{ name: "LEGACY", value: "fixture-legacy", type: "secret", origin: null }])
    expect({
      root: yield* origins(id),
      propagated,
      local,
      transferred: yield* origins(reference),
      unknown: yield* origins(grand.reference),
    }).toStrictEqual({
      root: [["TOKEN", id]],
      propagated: [["TOKEN", id]],
      local: [["TOKEN", child.id]],
      transferred: [
        ["FROM_INSTANCE", INSTANCE_ORIGIN],
        ["TOKEN", id],
      ],
      unknown: [["LEGACY", null]],
    })
  }).pipe(Effect.provide(inMemory))

describe("environment row origins", () => {
  it.effect(
    "a value keeps the origin of the thread or instance that chose it through propagation and transfer",
    keptOrigins,
  )
})
