import { expect } from "@effect/vitest"
import { ConfigProvider, Context, Effect, FileSystem, Layer, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { project } from "#conformance/scenarios/harness.ts"
import { PlatformLive, SqliteLive } from "#platform"
import { commandRegistry, openDatabase } from "#runtime/cli/shared.ts"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"
import { suiteSettings } from "#runtime/test/store/env-rows.ts"

export type Entry = "commandRegistry" | "Registry.layer" | "makeLayer"
export const entries: readonly Entry[] = ["commandRegistry", "Registry.layer", "makeLayer"]

// Disk modules export the test's actual function objects, so the same callbacks can observe both loaders.
const projectDirectory = Effect.fnUntraced(function* (setup: ExtendedSetup) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-snapshot-" })
  const input = project(setup)
  const definitions: Record<string, Record<string, unknown>> = {
    agents: Object.fromEntries(input.agents.map((a) => [a.name, a])),
    prompts: Object.fromEntries(input.prompts.map((p) => [p.name, p])),
    models: Object.fromEntries(input.models.map((m) => [m.name, m])),
    hooks: Object.fromEntries((input.hooks ?? []).map((h) => [h.id, h])),
    tools: input.tools ?? {},
    handlers: setup.handlers ?? {},
  }
  const key = `spindle-test-${crypto.randomUUID()}`
  Reflect.set(globalThis, key, definitions)
  yield* Effect.addFinalizer(() => Effect.sync(() => Reflect.deleteProperty(globalThis, key)))
  for (const [kind, group] of Object.entries(definitions)) {
    const dir = `${root}/agents/${kind}`
    yield* fs.makeDirectory(dir, { recursive: true })
    for (const name of Object.keys(group)) {
      yield* fs.writeFileString(
        `${dir}/${name}.mjs`,
        `export default globalThis[${JSON.stringify(key)}][${JSON.stringify(kind)}][${JSON.stringify(name)}]\n`,
      )
    }
  }
  return root
})

// A disk loader's runtime over the given stores.
const onDisk = <A, E, R, ROut, E2, R2>(
  entry: Exclude<Entry, "makeLayer">,
  setup: ExtendedSetup,
  config: ConfigProvider.ConfigProvider,
  body: Effect.Effect<A, E, R>,
  stores: Layer.Layer<ROut, E2, R2>,
) =>
  Effect.gen(function* () {
    const root = yield* projectDirectory(setup)
    const layer = entry === "commandRegistry" ? commandRegistry(root, 30) : Registry.layer(root)
    const runtime = Layer.provideMerge(supervisorLayer(), stores).pipe(
      Layer.provideMerge(layer),
      Layer.provideMerge(ConfigProvider.layer(config)),
    )
    return yield* Effect.gen(function* () {
      expect((yield* Registry).issues).toEqual([])
      if (entry === "commandRegistry") {
        expect((yield* Effect.serviceOption(SqlClient))._tag).toBe("None")
      }
      return yield* body
    }).pipe(Effect.provide(runtime))
  })

// The commandRegistry entry runs over the stores as `openDatabase` gives them to the CLI.
export const fromRegistry = <A, E, R>(
  entry: Entry,
  setup: ExtendedSetup,
  config: ConfigProvider.ConfigProvider,
  body: Effect.Effect<A, E, R>,
  filename = ":memory:",
) =>
  Effect.gen(function* () {
    if (entry === "makeLayer") {
      return yield* body.pipe(Effect.provide(makeLayer(setup, { filename, configProvider: config })))
    }
    if (entry === "commandRegistry") {
      return yield* onDisk(entry, setup, config, body, openDatabase(filename, suiteSettings))
    }
    return yield* onDisk(entry, setup, config, body, storeAt(filename))
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

// The peer attempts to acquire SQLite's actual lock. This also detects a callback run in a fresh Effect fiber
// which no longer carries the transaction service of its caller.
export const lockProbe = (filename: string) =>
  Effect.gen(function* () {
    const peer = Context.get(yield* Layer.build(SqliteLive({ filename })), SqlClient)
    yield* peer`PRAGMA busy_timeout=0`
    const run = Effect.runSyncWith(yield* Effect.context<never>())
    return () => {
      const acquired = run(Effect.result(peer`BEGIN IMMEDIATE`))
      if (Result.isFailure(acquired)) {
        expect(String(acquired.failure.cause.cause)).toMatch(/locked|busy/iu)
        return true
      }
      run(peer`ROLLBACK`)
      return false
    }
  })

export const startupOnly = (values: Readonly<Record<string, string>> = {}) => {
  let closed = false
  const startup: string[] = []
  const late: string[] = []
  const config = ConfigProvider.make((path) => {
    const name = path.join(".")
    if (closed) {
      late.push(name)
      return Effect.fail(new ConfigProvider.SourceError({ message: `late read of ${name}` }))
    }
    startup.push(name)
    const value = Object.hasOwn(values, name) ? values[name] : undefined
    return Effect.succeed(value === undefined ? undefined : ConfigProvider.makeValue(value))
  })
  return {
    config,
    startup,
    late,
    close: () => {
      closed = true
    },
  }
}
