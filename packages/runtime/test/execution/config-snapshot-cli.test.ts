import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler } from "@standardagents/spec"
import { Cause, ConfigProvider, Effect, Exit, Metric } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { openDatabase } from "#runtime/cli/shared.ts"
import { instanceEnv } from "#runtime/execution/config-snapshot.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { fromRegistry, lockProbe, onDisk } from "#runtime/test/execution/config-snapshot-fixtures.ts"
import { settled } from "#runtime/test/execution/tree-fixtures.ts"
import { checkSnapshotMisses } from "#runtime/test/snapshot-misses.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { suiteSettings } from "#runtime/test/store/env-rows.ts"

// Audit fix round 1, P1: the CLI opens its stores with `openDatabase`, so its callers hold no SqlClient.

// Audit fix round 1, P2: the names an immediate relationship reads, as a flag, a display name, and a transfer. The
// validator accepts any string for each, and any object, of any class, that holds them.
interface Names {
  readonly flag: string
  readonly title: string
  readonly transfer: string
}
const punctuated: Names = { flag: "ENABLE-CHILD", title: "DISPLAY-TITLE", transfer: "TRANSFER-KEY" }
const byClass: Names = { flag: "CLASS_FLAG", title: "CLASS_TITLE", transfer: "CLASS_TRANSFER" }
class Hints {
  readonly nameEnv = byClass.title
  readonly scopedEnv = [byClass.transfer]
}
class Related {
  readonly agent = "child"
  readonly optional = byClass.flag
  readonly immediate = new Hints()
}
const relationships = {
  punctuated: {
    agent: "child",
    optional: punctuated.flag,
    immediate: { nameEnv: punctuated.title, scopedEnv: [punctuated.transfer] },
  },
  byClass: new Related(),
}

const immediateSetup = (relationship: (typeof relationships)[keyof typeof relationships]) => ({
  provider: new ScriptedProvider([]),
  handlers: { answer: defineHandler({ execute: async () => {} }) },
  side: { subagents: [relationship] },
  agents: [defineAgent({ name: "child", sideA: { handler: "answer" }, sideB: { human: true } })],
})

// A provider whose answers change after startup, recording each read of the names and whether the writer lock is held.
const changing = (names: Names, locked: () => boolean) => {
  const state = { phase: "startup", reads: [] as { name: string; phase: string; held: boolean }[] }
  const answer = (name: string) => (name === names.flag ? "yes" : `${state.phase} ${name}`)
  const config = ConfigProvider.make((path) => {
    const name = path.join(".")
    if (!Object.values(names).includes(name)) {
      return Effect.undefined
    }
    state.reads.push({ name, phase: state.phase, held: locked() })
    return Effect.succeed(ConfigProvider.makeValue(answer(name)))
  })
  return { state, config }
}

// The create commits the startup answers, and the provider is read for each name once, at startup, without the lock.
const immediateCreate = (names: Names, relationship: (typeof relationships)[keyof typeof relationships]) =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const { state, config } = changing(names, yield* lockProbe(filename))
      const body = Effect.gen(function* () {
        state.phase = "changed"
        const root = yield* createThread("assistant")
        const [child] = yield* SubagentStore.use((store) => store.list(root.id))
        expect.assert(child)
        yield* settled(child.reference)
        expect(child.thread_name).toBe(`startup ${names.title}`)
        const transferred = yield* ThreadStore.use((store) => store.getEnv(child.reference, names.transfer))
        expect(transferred?.value).toBe(`startup ${names.transfer}`)
        expect(state.reads.toSorted((a, b) => a.name.localeCompare(b.name))).toStrictEqual(
          Object.values(names)
            .toSorted()
            .map((name) => ({ name, phase: "startup", held: false })),
        )
      })
      yield* onDisk(
        "commandRegistry",
        immediateSetup(relationship),
        config,
        body,
        openDatabase(filename, suiteSettings),
      )
    }),
  )

describe("the CLI's database layer", () => {
  it.effect("a create reads punctuated relationship names from startup, never under the writer lock", () =>
    immediateCreate(punctuated, relationships.punctuated),
  )

  it.effect("a create reads relationship names that class instances hold from startup, never under the lock", () =>
    immediateCreate(byClass, relationships.byClass),
  )

  it.effect("a transaction reads a name outside the snapshot as a recorded miss, never from the provider", () => {
    const reads: string[] = []
    const config = ConfigProvider.make((path) => {
      reads.push(path.join("."))
      return path[0] === "SPINDLE_CONFIG" ? Effect.undefined : Effect.succeed(ConfigProvider.makeValue("live value"))
    })
    return withDatabaseFile((filename) =>
      onDisk(
        "commandRegistry",
        { provider: new ScriptedProvider([]) },
        config,
        Effect.gen(function* () {
          const check = yield* checkSnapshotMisses
          const startup = reads.length
          const read = yield* Effect.exit(ThreadStore.use((store) => store.transaction(instanceEnv("UNLISTED_NAME"))))
          expect.assert(Exit.isFailure(read))
          expect(String(Cause.squash(read.cause))).toContain("UNLISTED_NAME")
          expect(reads.slice(startup)).toStrictEqual([])
          expect(Exit.isFailure(yield* Effect.exit(check()))).toBe(true)
        }),
        openDatabase(filename, suiteSettings),
      ),
    ).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
  })

  it.effect("a handle made inside a store transaction reads an undeclared name live after the commit", () =>
    fromRegistry(
      "Registry.layer",
      { provider: new ScriptedProvider([]) },
      ConfigProvider.fromEnvRecord({ UNDECLARED_LIVE: "live value" }),
      Effect.gen(function* () {
        const root = yield* createThread("assistant")
        const handle = yield* ThreadStore.use((store) => store.transaction(stateAtRest(root.id)))
        expect.assert(handle.instanceEnv)
        const read = handle.instanceEnv
        expect(yield* Effect.promise(() => read("UNDECLARED_LIVE"))).toBe("live value")
      }),
    ),
  )
})
