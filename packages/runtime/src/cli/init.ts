import { Console, Effect, FileSystem, Option, Path, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { commandErrors, fail } from "#runtime/cli/shared.ts"

type ProviderChoice = "openrouter" | "openai-compatible" | "anthropic"

interface ProviderPreset {
  readonly importName: string
  readonly defaultModel: string
  readonly envHint: string
}

const PROVIDERS: Readonly<Record<ProviderChoice, ProviderPreset>> = {
  openrouter: {
    importName: "openrouter",
    defaultModel: "openai/gpt-4.1-mini",
    envHint: "OPENROUTER_API_KEY",
  },
  "openai-compatible": {
    importName: "openaiCompatible",
    defaultModel: "gpt-4.1-mini",
    envHint: "OPENAI_BASE_URL and OPENAI_API_KEY",
  },
  anthropic: {
    importName: "anthropic",
    defaultModel: "claude-haiku-4-5",
    envHint: "ANTHROPIC_API_KEY",
  },
}

const AGENT_NAME = /^[a-z][a-z0-9_]*$/u
const NON_ID = /[^a-z0-9]+/gu
const EDGE_UNDERSCORES = /^_+|_+$/gu

const RuntimePackage = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
    dependencies: Schema.Struct({
      "@standardagents/spec": Schema.String,
      zod: Schema.String,
    }),
  }),
)

const runtimeVersions = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL("../../package.json", import.meta.url))
  const pkg = yield* Schema.decodeEffect(RuntimePackage)(yield* fs.readFileString(file))
  return {
    spindle: pkg.version,
    spec: pkg.dependencies["@standardagents/spec"],
    zod: pkg.dependencies.zod,
  }
})

const deriveAgentName = (directoryName: string): string => {
  const normalized = directoryName.toLowerCase().replaceAll(NON_ID, "_").replaceAll(EDGE_UNDERSCORES, "")
  return AGENT_NAME.test(normalized) ? normalized : "assistant"
}

const derivePackageName = (directoryName: string, fallback: string): string => {
  const normalized = directoryName
    .toLowerCase()
    .replaceAll(NON_ID, "-")
    .replaceAll(/^-+|-+$/gu, "")
  return normalized.length > 0 ? normalized : fallback.replaceAll("_", "-")
}

const packageJsonContent = (
  packageName: string,
  versions: { readonly spindle: string; readonly spec: string; readonly zod: string },
) =>
  `${JSON.stringify(
    {
      name: packageName,
      private: true,
      type: "module",
      dependencies: {
        "@standardagents/spec": versions.spec,
        "spindle-runtime": versions.spindle,
        zod: versions.zod,
      },
      devDependencies: {
        "@types/node": "^22.0.0",
        typescript: "^5.8.0",
      },
    },
    null,
    2,
  )}\n`

const tsconfigContent = () =>
  `${JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        allowImportingTsExtensions: true,
        types: ["node"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["agents/**/*.ts", ".agents/types.d.ts"],
    },
    null,
    2,
  )}\n`

const modelContent = (preset: ProviderPreset, defaultModel: string) =>
  `import { defineModel } from "@standardagents/spec"
import { ${preset.importName} } from "spindle-runtime"

const optionalNumber = (value: string | undefined): number | undefined => {
  if (value === undefined || value === "") {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export default defineModel({
  name: "default",
  provider: ${preset.importName},
  model: process.env.MODEL_ID ?? ${JSON.stringify(defaultModel)},
  inputPrice: optionalNumber(process.env.MODEL_INPUT_PRICE),
  outputPrice: optionalNumber(process.env.MODEL_OUTPUT_PRICE),
  cachedPrice: optionalNumber(process.env.MODEL_CACHED_PRICE),
  capabilities: {
    supportsToolCalls: true,
    supportsStreaming: true,
  },
})
`

const toolContent = () =>
  `import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Save a short note in thread state and return confirmation.",
  args: z.object({
    key: z.string().describe("Note key"),
    value: z.string().describe("Note value"),
  }),
  execute: async (state, { key, value }) => {
    await state.setValue(key, value)
    return { status: "success", result: JSON.stringify({ saved: key, value }) }
  },
})
`

const promptContent = (agentName: string) =>
  `import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: ${JSON.stringify(agentName)},
  toolDescription: "General-purpose starter prompt",
  model: "default",
  prompt: "You are a concise, accurate assistant. Use save_note when the user asks you to remember something.",
  tools: ["save_note"],
  includeChat: true,
})
`

const agentContent = (agentName: string) =>
  `import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: ${JSON.stringify(agentName)},
  sideA: {
    prompt: ${JSON.stringify(agentName)},
    stopOnResponse: true,
  },
  sideB: { human: true },
})
`

const sampleScriptContent = () =>
  `${JSON.stringify(
    {
      responses: [
        {
          toolCalls: [
            {
              name: "save_note",
              arguments: { key: "status", value: "ready" },
            },
          ],
        },
        {
          text: "Saved status as ready.",
        },
      ],
    },
    null,
    2,
  )}\n`

const scaffoldFiles = (
  agentName: string,
  packageName: string,
  preset: ProviderPreset,
  defaultModel: string,
  versions: { readonly spindle: string; readonly spec: string; readonly zod: string },
): readonly (readonly [string, string])[] => [
  ["package.json", packageJsonContent(packageName, versions)],
  ["tsconfig.json", tsconfigContent()],
  ["agents/models/default.ts", modelContent(preset, defaultModel)],
  ["agents/tools/save_note.ts", toolContent()],
  [`agents/prompts/${agentName}.ts`, promptContent(agentName)],
  [`agents/agents/${agentName}.ts`, agentContent(agentName)],
  ["scripts/sample.json", sampleScriptContent()],
]

export const initCommand = Command.make(
  "init",
  {
    dir: Argument.String("dir").pipe(
      Argument.withDescription("Directory to create or populate with a starter agent project"),
      Argument.withDefault("."),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Agent name in snake_case (defaults to the target directory name)"),
      Flag.optional,
    ),
    provider: Flag.Literals("provider", ["openrouter", "openai-compatible", "anthropic"]).pipe(
      Flag.withDescription("Built-in provider for agents/models/default.ts"),
      Flag.withDefault("openrouter"),
    ),
    model: Flag.String("model").pipe(
      Flag.withDescription("Default model ID for agents/models/default.ts"),
      Flag.optional,
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Overwrite existing files in the target directory"),
      Flag.withDefault(false),
    ),
  },
  ({ dir, name, provider, model, force }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(dir)
      const base = path.basename(root)
      const agentName = Option.match(name, {
        onNone: () => deriveAgentName(base),
        onSome: (given) => given,
      })
      if (!AGENT_NAME.test(agentName)) {
        return yield* fail(
          `invalid agent name ${JSON.stringify(agentName)}: use lowercase letters, digits, and underscores starting with a letter`,
        )
      }
      const preset = PROVIDERS[provider]
      const defaultModel = Option.getOrElse(model, () => preset.defaultModel)
      const versions = yield* runtimeVersions
      const files = scaffoldFiles(agentName, derivePackageName(base, agentName), preset, defaultModel, versions)

      if (!force) {
        const existing: string[] = []
        for (const [relative] of files) {
          if (yield* fs.exists(path.join(root, relative))) {
            existing.push(relative)
          }
        }
        if (existing.length > 0) {
          return yield* fail(
            `refusing to overwrite existing files in ${root}: ${existing.join(", ")}. Pass --force to overwrite.`,
          )
        }
      }

      for (const [relative, content] of files) {
        const target = path.join(root, relative)
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* fs.writeFileString(target, content)
      }

      yield* Console.log(`Initialized Spindle project in ${root}`)
      for (const [relative] of files) {
        yield* Console.log(`  ${relative}`)
      }
      yield* Console.log("")
      yield* Console.log("Next steps:")
      if (dir !== ".") {
        yield* Console.log(`  cd '${root.replaceAll("'", "'\\''")}'`)
      }
      yield* Console.log("  npm install")
      yield* Console.log("  npx spindle-runtime validate . --list")
      yield* Console.log("  npx spindle-runtime types .")
      yield* Console.log(
        `  npx spindle-runtime run ${agentName} --script scripts/sample.json -m "Save status as ready"`,
      )
      yield* Console.log(`  # For live runs, set ${preset.envHint} and omit --script`)
    }).pipe(commandErrors()),
).pipe(Command.withDescription("Scaffold a new Standard Agent Specification project"))
