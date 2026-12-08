import { describe, expect, it } from "@effect/vitest"
import { defineAgent } from "@standardagents/spec"
import { ConfigProvider, Effect } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { lookup } from "#runtime/execution/turn.ts"
import { providerConfig } from "#runtime/providers/config.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { fromRegistry, startupOnly } from "#runtime/test/execution/config-snapshot-fixtures.ts"

const state = Effect.flatMap(createThread("assistant"), (thread) => stateAtRest(thread.id))
const setup = () => ({ provider: new ScriptedProvider([]) })

const privateSettings = () => {
  const settings = startupOnly({
    SPINDLE_ENCRYPTION_KEY: "private key",
    SPINDLE_ENCRYPTION_KEY_FILE: "private path",
    SPINDLE_ENCRYPTION_KEY_FILE_SUFFIX: "application setting",
  })
  return fromRegistry(
    "Registry.layer",
    setup(),
    settings.config,
    Effect.gen(function* privateSettings() {
      const user = yield* state
      expect.assert(user.instanceEnv)
      const instance = user.instanceEnv
      yield* Effect.promise(async () => {
        for (const name of ["SPINDLE_ENCRYPTION_KEY", "SPINDLE_ENCRYPTION_KEY_FILE"]) {
          await expect(instance(name)).resolves.toBeUndefined()
          await expect(user.env(name)).rejects.toThrow("has no value")
        }
        await expect(user.env("SPINDLE_ENCRYPTION_KEY_FILE_SUFFIX")).resolves.toBe("application setting")
      })
      expect(settings.startup.slice(0, 2).sort()).toStrictEqual([
        "SPINDLE_ENCRYPTION_KEY",
        "SPINDLE_ENCRYPTION_KEY_FILE",
      ])
      for (const name of settings.startup.slice(2)) {
        expect(["SPINDLE_ENCRYPTION_KEY", "SPINDLE_ENCRYPTION_KEY_FILE"]).not.toContain(name)
      }
    })
  )
}

const unreadableSlot = () => {
  const input = setup()
  Object.assign(input.provider.factory, { configSlots: { token: { defaultEnv: "BROKEN_SLOT", type: "text" } } })
  let recovered = false
  const config = ConfigProvider.make(([name]) =>
    name === "BROKEN_SLOT"
      ? recovered
        ? Effect.succeed(ConfigProvider.makeValue("back online"))
        : Effect.fail(new ConfigProvider.SourceError({ message: "store offline" }))
      : Effect.undefined
  )
  return fromRegistry(
    "Registry.layer",
    input,
    config,
    Effect.gen(function* unreadableSlot() {
      recovered = true
      const user = yield* state
      expect.assert(user.instanceEnv)
      const instance = user.instanceEnv
      yield* Effect.promise(async () => {
        await expect(instance("BROKEN_SLOT")).rejects.toThrow("read failed")
        await expect(user.env("BROKEN_SLOT")).rejects.toThrow("read failed")
      })
      const model = yield* lookup("model", "scripted", undefined)
      expect.assert(model)
      const error = yield* Effect.flip(providerConfig(model, newSecrets()))
      expect(error.message).toContain("read failed for BROKEN_SLOT")
    })
  )
}

const snapshotAndLiveReads = () => {
  const input = setup()
  Object.assign(input.provider.factory, { metadata: [{ SNAP_KEY: ["SNAP_VALUE", "SNAP_ABSENT"] }] })
  Object.defineProperty(input.provider.factory, "hidden", { value: { label: "FIXED_SETTING" } })
  const values: Record<string, string> = {
    SNAP_KEY: "key before",
    SNAP_VALUE: "value before",
    FIXED_SETTING: "startup",
    LIVE: "live before",
  }
  const reads: string[] = []
  const config = ConfigProvider.make((path) => {
    const name = path.join(".")
    reads.push(name)
    const value = Object.hasOwn(values, name) ? values[name] : undefined
    return Effect.succeed(value === undefined ? undefined : ConfigProvider.makeValue(value))
  })
  return fromRegistry(
    "Registry.layer",
    input,
    config,
    Effect.gen(function* snapshotAndLiveReads() {
      const startup = [...reads]
      Object.assign(values, {
        SNAP_KEY: "key after",
        SNAP_VALUE: "value after",
        SNAP_ABSENT: "added",
        FIXED_SETTING: "changed",
        LIVE: "live after",
      })
      const user = yield* state
      expect.assert(user.instanceEnv)
      const instance = user.instanceEnv
      yield* Effect.promise(async () => {
        await expect(user.env("SNAP_KEY")).resolves.toBe("key before")
        await expect(instance("SNAP_VALUE")).resolves.toBe("value before")
        await expect(instance("SNAP_ABSENT")).resolves.toBeUndefined()
        await expect(instance("FIXED_SETTING")).resolves.toBe("startup")
        await expect(user.env("SNAP_ABSENT")).rejects.toThrow("has no value")
        await expect(user.env("LIVE")).resolves.toBe("live after")
        values.LIVE = "live again"
        await expect(instance("LIVE")).resolves.toBe("live again")
      })
      for (const name of ["SNAP_KEY", "SNAP_VALUE", "SNAP_ABSENT", "FIXED_SETTING"]) {
        expect(startup.filter((read) => read === name)).toStrictEqual([name])
        expect(reads.slice(startup.length)).not.toContain(name)
      }
      expect(startup).not.toContain("LIVE")
    })
  )
}

const discoveredSlot = () => {
  class Slot {
    readonly type = "text"
    get defaultEnv() {
      return ["DISCOVERED", "SLOT"].join("_")
    }
  }
  const input = setup()
  Object.assign(input.provider.factory, { configSlots: { label: new Slot() } })
  const settings = startupOnly({ DISCOVERED_SLOT: "initial label" })
  return fromRegistry(
    "Registry.layer",
    input,
    settings.config,
    Effect.gen(function* discoveredSlot() {
      settings.close()
      const model = yield* lookup("model", "scripted", undefined)
      expect.assert(model)
      expect(yield* providerConfig(model, newSecrets())).toStrictEqual({ label: "initial label" })
      expect(settings.startup.filter((name) => name === "DISCOVERED_SLOT")).toStrictEqual(["DISCOVERED_SLOT"])
      expect(settings.late).toStrictEqual([])
    })
  )
}

const immediateChild = () => {
  const settings = startupOnly({
    ENABLE_CHILD: "yes",
    CHILD_TITLE: "Visible title",
    CHILD_DESCRIPTION: "Visible description",
  })
  const input = {
    ...setup(),
    side: {
      subagents: [
        {
          agent: "child",
          optional: "ENABLE_CHILD",
          immediate: { nameEnv: "CHILD_TITLE", descriptionEnv: "CHILD_DESCRIPTION" },
        },
      ],
    },
    agents: [defineAgent({ name: "child", sideA: { prompt: "assistant" }, sideB: { human: true } })],
  }
  return fromRegistry(
    "Registry.layer",
    input,
    settings.config,
    Effect.gen(function* immediateChild() {
      settings.close()
      const root = yield* createThread("assistant")
      const rows = yield* SubagentStore.use((store) => store.list(root.id))
      expect(rows).toMatchObject([{ thread_name: "Visible title", description: "Visible description", agent: "child" }])
      for (const key of ["ENABLE_CHILD", "CHILD_TITLE", "CHILD_DESCRIPTION"]) {
        expect(settings.startup.filter((name) => name === key)).toStrictEqual([key])
      }
      expect(settings.late).toStrictEqual([])
    })
  )
}

describe("startup configuration", () => {
  it.effect("hides exactly the two runtime settings after reading them first", privateSettings)

  it.effect("preserves a read error for user reads and a model slot after the provider recovers", unreadableSlot)

  it.effect(
    "keeps definition keys, values and absences frozen while undeclared user reads stay live",
    snapshotAndLiveReads
  )

  it.effect("retains a slot name discovered while preparing the model", discoveredSlot)

  it.effect("creates an immediate child from names used only in the relationship", immediateChild)
})
