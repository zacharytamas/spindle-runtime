import { Effect, FileSystem, Path, Stream } from "effect"
import { startCommand } from "#runtime/test/cli/processes.ts"

export const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const runtime = yield* path.fromFileUrl(new URL("../../", import.meta.url))
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-types-" })
  const at = (name: string) => path.join(root, name)
  const write = Effect.fn(function* (name: string, content: string) {
    yield* fs.makeDirectory(path.dirname(at(name)), { recursive: true })
    yield* fs.writeFileString(at(name), content)
  })
  yield* fs.makeDirectory(at("agents"))
  yield* fs.makeDirectory(at("node_modules/@standardagents"), { recursive: true })
  for (const name of ["@standardagents/spec", "zod"]) {
    yield* fs.symlink(yield* fs.realPath(path.join(runtime, "node_modules", name)), at(`node_modules/${name}`))
  }
  yield* write("package.json", '{"type":"module"}')
  yield* write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { strict: true, target: "es2023", module: "nodenext", types: [] },
      include: ["consumer.ts", ".agents/types.d.ts"],
    }),
  )
  return { root, at, fs, write, runtime, output: at(".agents/types.d.ts") }
})

export const command = (cwd: string, words: readonly string[]) =>
  Effect.gen(function* () {
    const output = { out: "", err: "" }
    const child = yield* startCommand(
      cwd,
      words,
      (channel, stream) =>
        Effect.gen(function* () {
          output[channel] = yield* Stream.mkString(stream)
        }),
      { cwd },
    )
    const code = yield* child.exit
    return { code, ...output, text: output.out + output.err }
  }).pipe(Effect.timeout("15 seconds"), Effect.scoped)

export const tsc = Effect.fn(function* (root: string, ...args: string[]) {
  const path = yield* Path.Path
  const compiler = yield* path.fromFileUrl(new URL("../../../../node_modules/typescript/bin/tsc", import.meta.url))
  return yield* command(root, [compiler, "--pretty", "false", ...args])
})

export const buildRuntime = Effect.fn(function* (runtime: string, ...flags: string[]) {
  const fs = yield* FileSystem.FileSystem
  const pkg = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-built-" })
  yield* fs.copy(`${runtime}/package.json`, `${pkg}/package.json`)
  const build = yield* tsc(runtime, "-p", "tsconfig.build.json", "--outDir", `${pkg}/dist`, ...flags)
  if (build.code !== 0) {
    return yield* Effect.die(new Error(`Runtime build exited ${build.code}: ${build.text}`))
  }
  return pkg
})

export const compile = (root: string) => tsc(root, "--noEmit", "-p", "tsconfig.json")

export const tool = 'export default { description: "Look up a word", execute: async () => ({ status: "success" }) }'

const packed = (name: string, packageId: string, field: string) => ({
  manifest: JSON.stringify({
    name,
    type: "module",
    keywords: ["standardagent"],
    standardagent: { entryAgents: ["front"] },
  }),
  entry: `import { z } from "zod"
    import { defineHandler } from "@standardagents/spec"
    export const __meta = { packageId: "${packageId}", version: "1.0.0", entryAgents: ["front"], packedAt: 0 }
    const agent = name => ({ name, sideA: { prompt: "ask" }, sideB: { human: true } })
    export const agents = { front: async () => agent("front"), helper: async () => agent("helper") }
    export const prompts = { ask: async () => ({
      name: "ask", model: "private_model", toolDescription: "Ask", prompt: "Ask", requiredSchema: z.object({ ${field}: z.string() })
    }) }
    export const models = { private_model: async () => ({ name: "private_model", model: "test", provider: () => {} }) }
    export const tools = { private_tool: async () => ({ description: "Internal", execute: async () => ({ status: "success" }) }) }
    export const handlers = { private_handler: async () => defineHandler({ description: "Internal", execute: async () => {} }) }
    export const hooks = { private_hook: async () => ({ id: "private_hook", hook: "filter_messages", execute: async (_, m) => m }) }
  `,
})

export const populated = Effect.gen(function* () {
  const fixture = yield* project
  const { write } = fixture
  for (const [directory, name, packageId, field] of [
    ["agents/packed/local", "standardagent-local", "local", "topic"],
    [
      "node_modules/@team/standardagent-research",
      "@team/standardagent-research",
      "@team/standardagent-research",
      "subject",
    ],
  ] as const) {
    const { manifest, entry } = packed(name, packageId, field)
    yield* write(`${directory}/package.json`, manifest)
    yield* write(`${directory}/index.js`, entry)
  }
  yield* write("agents/models/first.ts", `export default { name: "zed", model: "test", provider: () => {} }`)
  yield* write("agents/models/second.ts", `export default { name: "a'b", model: "test", provider: () => {} }`)
  yield* write(
    "agents/prompts/request.ts",
    String.raw`import { z } from "zod"
    export default { name: "ask", model: "zed", toolDescription: "Ask", prompt: "Ask", requiredSchema: z.object({
      query: z.string(), limit: z.number().optional(), "author's\\name\n": z.string()
    }) }`,
  )
  yield* write(
    "agents/prompts/reply.ts",
    `import { z } from "zod"
    export default { name: "reply", model: "zed", toolDescription: "Answer", prompt: "Answer", requiredSchema: z.object({ answer: z.string() }) }`,
  )
  yield* write(
    "agents/agents/support.ts",
    `export default {
    name: "desk", sideA: { prompt: "ask" }, sideB: { prompt: "reply" }
  }`,
  )
  yield* write(
    "agents/agents/intake.ts",
    `export default {
    name: "intake", sideA: { human: true }, sideB: { prompt: "reply" }
  }`,
  )
  yield* write("agents/tools/lookup.ts", tool)
  yield* write("agents/tools/__proto__.ts", tool)
  yield* write(
    "agents/hooks/filter.ts",
    `import { defineHook } from "@standardagents/spec"
    export default defineHook({ hook: "filter_messages", id: "trim", execute: async (_, messages) => messages })`,
  )
  yield* write(
    "agents/handlers/relay.ts",
    `import { defineHandler } from "@standardagents/spec"
    export default defineHandler({ description: "Relay", execute: async () => {} })`,
  )
  return fixture
})
