import { expect } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Layer } from "effect"
import { project } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { commandRegistry } from "#runtime/cli/shared.ts"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { type ExtendedSetup, makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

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
    for (const name of Object.keys(group))
      yield* fs.writeFileString(
        `${dir}/${name}.mjs`,
        `export default globalThis[${JSON.stringify(key)}][${JSON.stringify(kind)}][${JSON.stringify(name)}]\n`,
      )
  }
  return root
})

export const fromRegistry = <A, E, R>(
  entry: Entry,
  setup: ExtendedSetup,
  config: ConfigProvider.ConfigProvider,
  body: Effect.Effect<A, E, R>,
  stores = inMemory,
) =>
  Effect.gen(function* () {
    if (entry === "makeLayer")
      return yield* body.pipe(Effect.provide(makeLayer(setup, { stores, configProvider: config })))
    const root = yield* projectDirectory(setup)
    const layer = entry === "commandRegistry" ? commandRegistry(root, 30) : Registry.layer(root)
    const runtime = Layer.provideMerge(supervisorLayer(), stores).pipe(
      Layer.provideMerge(layer),
      Layer.provideMerge(ConfigProvider.layer(config)),
    )
    return yield* Effect.gen(function* () {
      expect((yield* Registry).issues).toEqual([])
      return yield* body
    }).pipe(Effect.provide(runtime))
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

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
