import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PlatformLive, platformName } from "#platform"
import { buildRuntime, command, compile, project } from "#runtime/test/registry/typegen-fixture.ts"

const consumer = `
import type { Effect } from "effect"
import {
  anthropic, generateTypes, inspectModelRequest, openaiCompatible, openrouter,
  providerIdentity, publicMessages, queryProviderCatalog, TypeRegistryError,
  type GeneratedTypes, type GenerateTypesOptions, type ProviderCatalogClient,
  type RuntimeStreamHost, type RuntimeStreamHostOpenRequest, type RuntimeStreamHostOpenResult,
  type RuntimeStreamHostStream,
} from "spindle-runtime"
import { openaiCompatible as standaloneOpenaiCompatible } from "spindle-runtime/openai-compatible"

const options: GenerateTypesOptions = { root: ".", check: true }
const generation = generateTypes(options)
declare const generated: Effect.Success<typeof generation>
const result: GeneratedTypes = generated
const tag: "TypeRegistryError" = new TypeRegistryError({ message: "stale" })._tag
const names: string[] = [anthropic, openaiCompatible, standaloneOpenaiCompatible, openrouter].map(factory => providerIdentity(factory))
const catalog = queryProviderCatalog(openaiCompatible)
declare const resolved: Effect.Success<typeof catalog>
const client: ProviderCatalogClient = resolved
client.getModelsPage()
declare const stream: RuntimeStreamHostStream
const host: RuntimeStreamHost = {
  async open(request: RuntimeStreamHostOpenRequest): Promise<RuntimeStreamHostOpenResult> {
    return request.signal.aborted ? { ok: false, error: "closed" } : stream
  }
}
type AnthropicOptions = NonNullable<typeof anthropic.providerOptions>["_output"]
const validOptions: AnthropicOptions = { service_tier: "auto" }
// @ts-expect-error The provider schema narrows the service tier.
const invalidOptions: AnthropicOptions = { service_tier: "invalid" }
// @ts-expect-error The project root is required.
generateTypes({ check: true })
// @ts-expect-error The result is an Effect, not a synchronous declaration.
const immediate: GeneratedTypes = generation
// @ts-expect-error A model name is not a provider factory.
queryProviderCatalog("example")
// @ts-expect-error Inspection needs a model, request, state and secrets.
inspectModelRequest()
// @ts-expect-error A thread identifier cannot replace ThreadState.
publicMessages("thread")
// @ts-expect-error A successful open must supply both streams.
const invalid: RuntimeStreamHostOpenResult = { ok: true }
`

it.live(
  "ships a strict TypeScript API and executable JavaScript in the runtime tarball",
  () =>
    Effect.gen(function* () {
      const { root, runtime, fs, write } = yield* project
      const pkg = yield* buildRuntime(runtime)
      const packed = yield* command(pkg, ["npm", "pack", "--silent", "--ignore-scripts"])
      expect(packed.code, packed.text).toBe(0)
      const installed = `${root}/node_modules/spindle-runtime`
      yield* fs.makeDirectory(installed)
      const unpacked = yield* command(installed, [
        "tar",
        "-xzf",
        `${pkg}/${packed.text.trim()}`,
        "--strip-components=1",
      ])
      expect(unpacked.code, unpacked.text).toBe(0)
      // Reuse locked dependencies offline. Only the tarball supplies Spindle itself.
      yield* fs.symlink(`${runtime}/node_modules`, `${installed}/node_modules`)
      yield* fs.symlink(`${runtime}/node_modules/effect`, `${root}/node_modules/effect`)
      yield* write("consumer.ts", consumer)
      const checked = yield* compile(root)
      expect(checked.code, checked.text).toBe(0)
      yield* write(
        "smoke.mjs",
        [
          'import { providerIdentity, openaiCompatible } from "spindle-runtime"',
          'import { openaiCompatible as standalone } from "spindle-runtime/openai-compatible"',
          'if (standalone !== openaiCompatible || providerIdentity(standalone) !== "openai_compatible") process.exit(1)',
        ].join("\n"),
      )
      const loaded = yield* command(root, [platformName, "smoke.mjs"])
      expect(loaded.code, loaded.text).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  60_000,
)
